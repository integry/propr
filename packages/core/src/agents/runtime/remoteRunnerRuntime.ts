/**
 * Remote runners as an agent runtime (kind `remote`): a machine running
 * `propr runner` that executes runs placed on it like on any built-in runner.
 * One runtime instance per runner id, over one protocol connection to that
 * runner (see `remote/runnerConnection.ts`) opened through the transport
 * layer's channel provider (the runner's dial-out session).
 *
 * - Workspace: the clone transport only; the result comes back through the
 *   temporary result ref, with the bundle (read back with `collect`) as fallback.
 * - Credentials: per-run copies uploaded with the run; refreshed files are
 *   collected and written back through the credential broker.
 * - ProPR MCP and URL extension servers: a public MCP URL when one is
 *   configured and preferred, otherwise a forward on the runner connection to
 *   the internal API (`runner-forward`).
 * - Agent image: pulled by digest from the registry the instance names
 *   (`PROPR_REMOTE_RUNNER_IMAGE`), always for linux/amd64. A runner is probed
 *   once per image (pulled first when missing, then started with a trivial
 *   command) before its first run; the outcome, emulated included, is kept on the runner record.
 * - Runtime packages: a derived image the runner builds from the agent image
 *   with the list accepted for this runner, keyed by base digest and package
 *   list digest (see `remote/remoteRunnerImage.ts`). CLI versions other than
 *   the image's own are refused.
 * - Restricted networking: available only after the runner reports a successful enrolment probe.
 * - Admission: dispatch boundary; genuine removal is confirmed by the runner.
 *   A live owner can settle a task on the ordinary disconnect estimate, but
 *   releasing its attached slot requires confirmation from the runner.
 *   While the connection is lost the runner keeps its runs for its own grace
 *   window, so the runner's grace (`propr runner run --grace-seconds`) must not exceed
 *   this runtime's (`PROPR_REMOTE_RUNNER_GRACE_MS`, both 3 minutes by default).
 */
import type { AgentRunnerDefinition, InstanceSideChannel, RemoteRunnerAgentImageStatus } from '@propr/shared';
import { DEFAULT_RUNNER_GRACE_MS } from '@propr/shared';
import type { ExecutionResult } from '../../claude/docker/dockerExecutor.js';
import { assertNativeLogAdmission } from '../../diagnostics/managedLogRuntime.js';
import { extensionLaunchForRun } from '../../extensions/extensionLaunchContext.js';
import logger from '../../utils/logger.js';
import { dockerCapacityFromResources } from './dockerCapacity.js';
import type { AgentRunOptions } from './dockerRuntime.js';
import { extensionLaunchRefusal } from './extensionCapabilities.js';
import { RemoteLoginCleanupError, type RemoteLoginProcess, type RemoteLoginRequest } from './remoteLogin.js';
import { isRemoteAgentType } from './remoteRunMounts.js';
import { unsupportedRemoteRunnerMount } from './remote/remoteRunLaunch.js';
import { startRemoteRun, type RemoteExecutionRecord } from './remote/remoteRunExecution.js';
import { recordRunnerReap } from './remote/runnerReapReceipt.js';
import { recordRemoteRunTimeline, type RemoteRunTimelineRecorder } from './remote/remoteRunTimeline.js';
import { RemoteRunnerConnection, RemoteRunnerProtocolError, RemoteRunnerTransportError } from './remote/runnerConnection.js';
import {
    agentImageStatus, recordRemoteRunnerAgentImageStatus, remoteRunnerAgentImage, remoteRunnerCliVersionRefusal, REMOTE_RUNNER_IMAGE_TIMEOUT_MS,
} from './remote/remoteRunnerImage.js';
import { isRunnerMcpForwardUrl, runnerMcpForwardTarget, type RunnerMcpForwardTarget } from './remote/runnerMcpForwardConfig.js';
import type {
    AgentRunConfigSelection, AgentRunConfigSpec, AgentRunHandle, AgentRunLiveness, AgentRunSpec, AgentRuntime, AgentRuntimeAdmission, AgentRuntimeCapabilities, AgentRuntimeCapacity,
} from './types.js';

export const REMOTE_AGENT_RUNTIME = 'remote';
/** Runner setting naming the enrolled runner a `remote` runner definition drives (default: the definition's id). */
export const REMOTE_RUNNER_ID_SETTING = 'PROPR_REMOTE_RUNNER_ID';
/** Runner setting: how long a run survives a lost connection (its lease), in ms. */
export const REMOTE_RUNNER_GRACE_SETTING = 'PROPR_REMOTE_RUNNER_GRACE_MS';
/** Runner setting: `0` when the runner's agent image lacks the operator catalog executables. */
export const REMOTE_RUNNER_CATALOG_MCP_SETTING = 'PROPR_REMOTE_RUNNER_CATALOG_MCP';

const RUN_HANDLE = /^propr-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export interface RemoteRunnerRuntimeOptions {
    /** The enrolled runner this runtime drives. */
    runnerId: string;
    environment?: NodeJS.ProcessEnv;
    /** Provider declaration for a job whose service enforces the requested allowlist. */
    serviceEnforcesAllowlist?: boolean;
    authorizeRunnerStart?: (runnerId: string, runId: string, ephemeral: boolean) => Promise<void>;
    /** Opens a protocol channel to the runner; defaults to its dial-out session (in-process hub, or the API's internal endpoint). */
    channel?: () => Promise<InstanceSideChannel>;
    /** Opens the isolated interactive-login channel. Never use the worker channel as a fallback. */
    loginChannel?: () => Promise<InstanceSideChannel>;
    /** Lease given to each run, and the grace window a run survives a lost connection (default 3 minutes). */
    graceMs?: number;
    timeline?: RemoteRunTimelineRecorder;
    observeReap?: typeof recordRunnerReap;
    /** Margin on the existing ordinary disconnect estimate; never authorizes quarantine release. */
    leaseMarginMs?: number;
    reconnectDelayMs?: number;
    maxReconnectDelayMs?: number;
    /** The runner definition this runtime serves (its runtime package record); defaults to {@link runnerId}. */
    definitionId?: string;
    /** The runtime packages accepted for this runner; defaults to its record in the package state. */
    loadPackages?: () => Promise<readonly string[]>;
    /** Keeps a probe outcome on the runner record; defaults to the runners table (best effort). */
    recordImageStatus?: (runnerId: string, status: RemoteRunnerAgentImageStatus) => Promise<void>;
    /** Whether the runner is revoked, asked when its connection drops; defaults to its record in the runners table. */
    runnerRevoked?: (runnerId: string) => Promise<boolean>;
}

/**
 * Whether the enrolled runner `runnerId` is fenced: revoked, or its record deleted. Deleting an enrolled runner
 * revokes it first (`RemoteRunnerService.deleteRunner`), and the runner of an ephemeral provider machine is deleted
 * as soon as its run ends and the machine goes. Without the deleted case every such run waited out its lease (about
 * 3.5 minutes) after it had ended, because the machine it ran on could no longer confirm its execution gone.
 */
export async function runnerFenced(runnerId: string, lookup: (id: string) => Promise<{ state: string } | null> = runnerRecord): Promise<boolean> {
    const runner = await lookup(runnerId);
    return !runner || runner.state === 'revoked';
}

async function runnerRecord(runnerId: string): Promise<{ state: string } | null> {
    const [{ db }, { RemoteRunnerService }] = await Promise.all([import('../../db/connection.js'), import('../../runners/remoteRunnerService.js')]);
    return new RemoteRunnerService({ database: db }).getRunner(runnerId);
}

/**
 * How long the connection test waits for a probe (which pulls a missing image first). A pull that
 * takes longer goes on on the runner, so checking again once it is done probes at once.
 */
export const REMOTE_RUNNER_CHECK_PROBE_TIMEOUT_MS = 2 * 60_000;

/** How long a probe outcome is reused: an accepted runner for an hour, a refused one for a minute (so enabling emulation takes effect). */
const PROBE_TTL_MS = { accepted: 60 * 60_000, refused: 60_000 };

let directory: Promise<import('../../runners/runnerSessionDirectory.js').RunnerSessionDirectory> | undefined;

/** Where the API processes record the runner sessions they hold: the session directory over the instance Redis. */
function sessionDirectory(environment: NodeJS.ProcessEnv) {
    return directory ??= (async () => {
        const [{ Redis }, { createRedisRunnerSessionDirectory }] = await Promise.all([import('ioredis'), import('../../runners/runnerSessionDirectory.js')]);
        const redis = new Redis({ host: environment.REDIS_HOST || 'redis', port: Number(environment.REDIS_PORT || 6379), connectTimeout: 5000, maxRetriesPerRequest: 2 });
        redis.on('error', error => logger.debug({ error: error.message }, 'Runner session directory Redis unavailable'));
        return createRedisRunnerSessionDirectory(redis);
    })();
}

/** The worker's way to a dial-out runner: in-process when this process holds its session, else through the API holding it. */
async function defaultRunnerChannel(runnerId: string, environment: NodeJS.ProcessEnv): Promise<InstanceSideChannel> {
    const { openRunnerChannel } = await import('../../runners/runnerChannelClient.js');
    return openRunnerChannel(runnerId, { directory: await sessionDirectory(environment), environment });
}

/** Whether an API process holds a session of runner `runnerId` (this process's hub first, then the session directory). */
export async function remoteRunnerConnected(runnerId: string, environment: NodeJS.ProcessEnv = process.env): Promise<boolean> {
    const { getProcessRunnerSessionHub } = await import('../../runners/runnerSessionHub.js');
    if (getProcessRunnerSessionHub()?.hasSession(runnerId)) return true;
    return !!await (await sessionDirectory(environment)).lookup(runnerId);
}

/**
 * Probes `image` on a connected runner through its probe channel (see `probeRunnerAgentImage`):
 * beside the protocol connection a worker drives its runs over, which it never replaces.
 */
export async function probeRemoteRunnerAgentImage(runnerId: string, image: string, environment: NodeJS.ProcessEnv = process.env, probeTimeoutMs = REMOTE_RUNNER_CHECK_PROBE_TIMEOUT_MS) {
    const { probeRunnerAgentImage } = await import('../../runners/runnerChannelClient.js');
    return probeRunnerAgentImage(runnerId, image, { directory: await sessionDirectory(environment), environment, probeTimeoutMs });
}

function settingNumber(value: string | undefined): number | undefined {
    const parsed = Number(value);
    return value?.trim() && Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Keep the host a runner reports (operating system, architecture, engine
 * resources) on its record for Settings and `propr runner list`, and note its
 * resources as the denominator of its load. Best effort.
 */
async function recordRemoteRunnerHost(runnerId: string, report: import('@propr/shared').RunnerCapabilities): Promise<void> {
    try {
        const { noteRunnerResources, recordRunnerReportedHost } = await import('../../runners/runnerEvents.js');
        noteRunnerResources(runnerId, { cpus: report.docker.cpus, memoryBytes: report.docker.memoryBytes });
        const { db } = await import('../../db/connection.js');
        await recordRunnerReportedHost(db, runnerId, {
            os: report.os, arch: report.hostArchitecture, engineOs: report.docker.engineOs, engineArchitecture: report.docker.engineArchitecture,
            ...(report.docker.operatingSystem ? { operatingSystem: report.docker.operatingSystem } : {}),
            dockerVersion: report.docker.version, cpus: report.docker.cpus, memoryBytes: report.docker.memoryBytes,
            restrictedNetwork: report.restrictedNetwork, workspaceTransports: report.workspaceTransports, reportedAt: new Date().toISOString(),
        });
    } catch (error) {
        logger.debug({ runner: runnerId, error: (error as Error).message }, 'Could not record the host a runner reports');
    }
}

export class RemoteRunnerRuntime implements AgentRuntime<AgentRunOptions, ExecutionResult> {
    readonly kind = REMOTE_AGENT_RUNTIME;
    // Skill bundles and package servers travel with the run's upload; URL MCP servers go through the extension gateway.
    // Catalog stdio servers run from the agent image's own executables: the runner runs the instance's agent image.
    static readonly capabilities: AgentRuntimeCapabilities = {
        extensions: Object.freeze({ skills: true, remoteMcp: true, packageMcp: true, catalogMcp: true }),
        supportsRuntimePackages: true, supportsBindMounts: false, supportsRestrictedNetwork: false, supportsMcpPrivateNetwork: false,
        supportsMcpReachableUrl: true, supportsMcpRunnerForward: true, reattach: false, workspaceTransports: ['clone'] as const,
    };
    private readonly baseCapabilities: AgentRuntimeCapabilities;
    get capabilities(): AgentRuntimeCapabilities {
        if (!this.connection.connected || this.connection.hello?.restrictedNetwork !== true) return this.baseCapabilities;
        return {
            ...this.baseCapabilities, supportsRestrictedNetwork: true,
            restrictedNetworkEnforcement: {
                method: 'egress-proxy-socket',
                description: 'Docker runs with --network none and a read-only socket to the runner’s per-run allowlist proxy.',
            },
        };
    }

    async refreshNetworkCapability(): Promise<void> {
        // The current handshake owns this result. A missing or unreachable runner is unsupported.
        await this.connection.ensure().catch(() => undefined);
    }
    readonly unsupportedMount = unsupportedRemoteRunnerMount;
    readonly connection: RemoteRunnerConnection;
    private loginConnection?: RemoteRunnerConnection;
    private loginUsers = 0;
    private readonly openLoginChannel: () => Promise<InstanceSideChannel>;
    readonly runnerId: string;
    private readonly authorizeRunnerStart: NonNullable<RemoteRunnerRuntimeOptions['authorizeRunnerStart']>;
    private readonly environment: NodeJS.ProcessEnv;
    private readonly graceMs: number;
    private readonly timeline: RemoteRunTimelineRecorder;
    private readonly leaseMarginMs: number;
    /** Executions of this process, by run id (the admission handle). */
    private readonly records = new Map<string, RemoteExecutionRecord>();
    private lastCapacity?: { at: number; capacity: AgentRuntimeCapacity; hello?: RemoteRunnerConnection['hello'] };
    private closing = false;
    private readonly definitionId: string;
    private readonly loadPackages: () => Promise<readonly string[]>;
    private readonly recordImageStatus: (runnerId: string, status: RemoteRunnerAgentImageStatus) => Promise<void>;
    private readonly runnerRevoked: (runnerId: string) => Promise<boolean>;
    /** Probe outcomes by image, with when they were taken. */
    private readonly probes = new Map<string, { at: number; hello: RemoteRunnerConnection['hello']; status: Promise<RemoteRunnerAgentImageStatus> }>();

    /** Admitted at dispatch: the run id is attached before the start request, and the slot is freed only once removal is confirmed. */
    readonly admission: AgentRuntimeAdmission = {
        boundary: 'dispatch',
        identity: async () => `remote:${this.runnerId}`,
        assertEmpty: async () => {
            await this.connection.ensure();
            const runs = this.connection.hello?.runs ?? [];
            if (runs.length) throw new Error(`Agent admission state missing while runner ${this.runnerId} still holds ${runs.length} run(s); drain it before recovery`);
        },
        removeExecution: handle => this.removeExecution(handle),
        confirmExecutionGone: handle => this.confirmExecutionGone(handle),
    };

    constructor(options: RemoteRunnerRuntimeOptions) {
        this.runnerId = options.runnerId;
        this.authorizeRunnerStart = options.authorizeRunnerStart ?? (async (id, runId, ephemeral) => {
            const { createDefaultRemoteRunnerService } = await import('../../runners/remoteRunnerService.js');
            await (await createDefaultRemoteRunnerService()).authorizeRunnerStart(id, runId, ephemeral);
        });
        this.environment = options.environment ?? process.env;
        this.graceMs = options.graceMs ?? settingNumber(this.environment[REMOTE_RUNNER_GRACE_SETTING]) ?? DEFAULT_RUNNER_GRACE_MS;
        this.timeline = options.timeline ?? recordRemoteRunTimeline;
        this.leaseMarginMs = options.leaseMarginMs ?? 30_000;
        this.definitionId = options.definitionId ?? this.runnerId;
        const definitionId = this.definitionId;
        this.loadPackages = options.loadPackages ?? (async () => {
            const { loadAcceptedRemoteAgentRuntimePackages } = await import('./agentRuntimeRemotePackages.js');
            return loadAcceptedRemoteAgentRuntimePackages(definitionId);
        });
        this.recordImageStatus = options.recordImageStatus ?? recordRemoteRunnerAgentImageStatus;
        this.runnerRevoked = options.runnerRevoked ?? (id => runnerFenced(id));
        const catalogMcp = !['0', 'false', 'off', 'no'].includes(this.environment[REMOTE_RUNNER_CATALOG_MCP_SETTING]?.trim().toLowerCase() ?? '');
        this.baseCapabilities = catalogMcp ? RemoteRunnerRuntime.capabilities
            : { ...RemoteRunnerRuntime.capabilities, extensions: Object.freeze({ skills: true, remoteMcp: true, packageMcp: true, catalogMcp: false }) };
        if (options.serviceEnforcesAllowlist) this.baseCapabilities = { ...this.baseCapabilities, supportsRestrictedNetwork: true };
        const environment = this.environment;
        this.openLoginChannel = options.loginChannel ?? (async () => {
            const { openRunnerLoginChannel } = await import('../../runners/runnerChannelClient.js');
            return openRunnerLoginChannel(this.runnerId, { directory: await sessionDirectory(environment), environment });
        });
        this.connection = new RemoteRunnerConnection({
            runnerId: this.runnerId, observeReap: options.observeReap ?? recordRunnerReap,
            channel: options.channel ?? (() => defaultRunnerChannel(this.runnerId, environment)),
            ...(options.reconnectDelayMs !== undefined ? { reconnectDelayMs: options.reconnectDelayMs } : {}),
            ...(options.maxReconnectDelayMs !== undefined ? { maxReconnectDelayMs: options.maxReconnectDelayMs } : {}),
        });
    }

    unsupportedAgentConfig(config: AgentRunConfigSelection | null, spec: AgentRunConfigSpec): string | undefined {
        if (!isRemoteAgentType(spec.profile.agentType)) return 'Remote runners run Claude Code, Codex, Antigravity, OpenCode, Mistral Vibe and Pi';
        return remoteRunnerCliVersionRefusal(config);
    }

    /** The agent image by digest this runner pulls for a run whose spec names `specImage`; throws the refusal. */
    agentImage(specImage?: string): string {
        return remoteRunnerAgentImage(this.runnerId, this.environment, specImage);
    }

    /**
     * The run probe: the runner starts `image` with a trivial command (pulling it by digest first when
     * missing). Accepted natively or under emulation, or refused with how to enable emulation; the
     * outcome is kept on the runner record and reused for a while. `force` probes again.
     */
    async probeAgentImage(image: string, { force = false }: { force?: boolean } = {}): Promise<RemoteRunnerAgentImageStatus> {
        // Reconnecting may have replaced the runner, even when the runner id and digest match.
        await this.connection.ensure();
        const hello = this.connection.hello;
        const cached = this.probes.get(image);
        if (cached && cached.hello === hello && !force) {
            const age = Date.now() - cached.at;
            const fresh = cached.status.then(status => age < (status.execution === 'refused' ? PROBE_TTL_MS.refused : PROBE_TTL_MS.accepted));
            return fresh.then(ok => ok ? cached.status : this.probeAgentImage(image, { force: true }));
        }
        const status = (async () => {
            let outcome: RemoteRunnerAgentImageStatus;
            try {
                const probe = await this.connection.request<'probe-image'>({ op: 'probe-image', image }, { timeoutMs: REMOTE_RUNNER_IMAGE_TIMEOUT_MS });
                outcome = agentImageStatus(image, { probe });
            } catch (error) {
                // Neither a dropped connection nor an incompatible peer is an image refusal.
                if (error instanceof RemoteRunnerTransportError || error instanceof RemoteRunnerProtocolError) {
                    if (this.probes.get(image)?.hello === hello) this.probes.delete(image);
                    throw error;
                }
                outcome = agentImageStatus(image, { error: (error as Error).message });
            }
            await this.recordImageStatus(this.runnerId, outcome)
                .catch(error => logger.debug({ runner: this.runnerId, error: (error as Error).message }, 'Could not record the agent image probe on the runner'));
            if (outcome.execution === 'emulated') logger.info({ runner: this.runnerId, image, engine: outcome.engineArchitecture }, 'Remote runner runs the agent image under emulation');
            if (outcome.execution === 'refused') logger.warn({ runner: this.runnerId, image, error: outcome.error }, 'Remote runner cannot start the agent image');
            return outcome;
        })();
        this.probes.set(image, { at: Date.now(), hello, status });
        return status;
    }

    /**
     * Inferred from the runner's own report (its Docker engine's CPUs and
     * memory over the per-run limits), cached for a minute. While the runner
     * cannot be reached its last report stands; before any, nothing is inferred.
     */
    async capacity(): Promise<AgentRuntimeCapacity> {
        const cached = this.lastCapacity;
        if (cached && this.connection.connected && cached.hello === this.connection.hello && Date.now() - cached.at < 60_000) return cached.capacity;
        try {
            const report = await this.connection.request<'capabilities'>({ op: 'capabilities' }, { timeoutMs: 15_000 });
            void recordRemoteRunnerHost(this.runnerId, report);
            if (report.limit === 1) return { limit: 1, source: 'ephemeral runner' };
            const inferred = dockerCapacityFromResources({ cpus: report.docker.cpus, memoryBytes: report.docker.memoryBytes }, this.environment);
            const capacity = { limit: inferred.limit, source: `runner ${this.runnerId} reports ${inferred.source.replace(/^docker info: /, '')}` };
            this.lastCapacity = { at: Date.now(), capacity, hello: this.connection.hello };
            return capacity;
        } catch (error) {
            if (error instanceof RemoteRunnerProtocolError) {
                // A former runner's capacity must not admit work on its incompatible replacement.
                const capacity = { limit: 0, source: error.message };
                this.lastCapacity = { at: Date.now(), capacity };
                return capacity;
            }
            logger.debug({ runner: this.runnerId, error: (error as Error).message }, 'Remote runner capacity unavailable');
            return this.lastCapacity?.capacity ?? { limit: null, source: `runner ${this.runnerId} has not reported its capacity (not connected)` };
        }
    }

    async inspectTaskLiveness(taskId: string): Promise<AgentRunLiveness> {
        const records = [...this.records.values()].filter(record => record.taskId === taskId);
        if (records.some(record => !record.settled)) return 'running';
        return records.length ? 'stopped' : 'unavailable';
    }

    async close(): Promise<void> {
        this.closing = true;
        this.connection.close();
        this.loginConnection?.close();
    }

    /** The forward a run needs: for its ProPR MCP grant over the runner forward, or for an extension gateway on the forward listener. */
    private forwardTarget(spec: AgentRunSpec, gatewayUrl: string | undefined): RunnerMcpForwardTarget | undefined {
        const grant = spec.mcpGrant?.transport === 'runner-forward' ? spec.mcpGrant : undefined;
        const gateway = gatewayUrl && isRunnerMcpForwardUrl(gatewayUrl) ? gatewayUrl : undefined;
        if (!grant && !gateway) return undefined;
        const target = runnerMcpForwardTarget(this.environment);
        if ('reason' in target) throw new Error(`Runner ${this.runnerId} cannot forward ProPR MCP: ${target.reason}`);
        if (grant && grant.url !== target.url) throw new Error('The ProPR MCP grant URL does not match the runner forward listener');
        if (gateway && gateway.replace(/\/+$/, '') !== target.url.replace(/\/api\/mcp$/, '/api/extensions/mcp')) {
            throw new Error('The extension gateway URL does not match the runner forward listener');
        }
        return target;
    }

    start(spec: AgentRunSpec, options: AgentRunOptions = {}): AgentRunHandle<ExecutionResult> {
        if (this.closing) throw new Error(`The runtime of runner ${this.runnerId} is closed`);
        // Library items arrive filtered for this runtime; refuse a launch that still carries a class it cannot apply.
        const extension = extensionLaunchForRun(this.kind, [], { ...options, agentRun: { spec } });
        const extensionRefusal = extension && extensionLaunchRefusal(this, extension.requires);
        if (extensionRefusal) throw extensionRefusal;
        assertNativeLogAdmission(options.diagnostics);
        const forwardTarget = this.forwardTarget(spec, extension?.gatewayUrl);
        return startRemoteRun({
            kind: this.kind, runnerId: this.runnerId, connection: this.connection, leaseMs: this.graceMs, graceMs: this.graceMs,
            timeline: this.timeline, records: this.records, runnerRevoked: this.runnerRevoked, ...(forwardTarget ? { forwardTarget } : {}),
            authorizeRunnerStart: this.authorizeRunnerStart, serviceEnforcesAllowlist: this.baseCapabilities.supportsRestrictedNetwork,
            agentImage: image => this.agentImage(image), loadPackages: this.loadPackages, probe: image => this.probeAgentImage(image),
            ...(extension ? { extension: { skillFiles: extension.skillFiles, secrets: extension.secrets, packageInstall: extension.packageInstall, beforeLaunch: () => extension.beforeLaunch() } } : {}),
        }, spec, options);
    }

    /**
     * An interactive agent login as a run on this runner (see `remote/remoteRunnerLogin.ts`): for an
     * instance without a local Docker daemon. `image` is the agent's image, used when the runner's
     * settings name no agent image by digest.
     */
    async startLogin(request: RemoteLoginRequest, options: {
        image?: string; location?: string; onClosing?: () => void; onClose?: () => Promise<void>;
        /** Only a provider claim for a fresh, single-use machine owns the primary channel. */
        exclusiveMachine?: boolean;
    } = {}): Promise<RemoteLoginProcess> {
        if (this.closing) throw new Error(`The runtime of runner ${this.runnerId} is closed`);
        const { startRunnerLogin } = await import('./remote/remoteRunnerLogin.js');
        const image = this.agentImage(options.image);
        request.signal.throwIfAborted();
        if (this.closing) throw new Error(`The runtime of runner ${this.runnerId} is closed`);
        const isolatedChannel = options.exclusiveMachine !== true;
        const connection = isolatedChannel
            ? this.loginConnection ??= new RemoteRunnerConnection({ runnerId: this.runnerId, channel: this.openLoginChannel })
            : this.connection;
        if (isolatedChannel) this.loginUsers++;
        let released = false;
        const releaseLoginChannel = () => {
            if (!isolatedChannel || released) return;
            released = true;
            if (--this.loginUsers === 0) {
                connection.close();
                this.loginConnection = undefined;
            }
        };
        try {
            return await startRunnerLogin({
                connection, isolatedChannel, runnerId: this.runnerId, image,
                authorize: (runId, ephemeral) => this.authorizeRunnerStart(this.runnerId, runId, ephemeral),
                graceMs: this.graceMs, onClosing: options.onClosing,
                ...(options.location ? { location: options.location } : {}),
                onClose: async () => {
                    // A cleanup retry retains the same login connection until physical removal is confirmed.
                    releaseLoginChannel();
                    await options.onClose?.();
                },
            }, request);
        } catch (error) {
            if (!(error instanceof RemoteLoginCleanupError)) releaseLoginChannel();
            throw error;
        }
    }

    /** Removes a run on the runner and resolves once the runner confirms it gone (or reports it does not hold it). */
    async removeExecution(handle: string): Promise<void> {
        if (!RUN_HANDLE.test(handle)) throw new Error('Invalid remote runner execution handle');
        const record = this.records.get(handle);
        if (record?.removed || this.connection.reapedRun(handle)) return;
        try {
            await this.connection.confirmRemoval(handle);
        } catch (error) {
            if (!this.connection.reapedRun(handle)) throw error;
        }
        if (record) record.removed = true;
    }

    /** A lease estimate can end the wait, but never confirms removal. */
    async confirmExecutionGone(handle: string): Promise<void | 'lease_elapsed'> {
        const record = this.records.get(handle);
        try {
            if (record && (!record.mayExist || record.removed)) return;
            await this.removeExecution(handle);
        } catch (error) {
            if (!record || await this.runnerRevoked(this.runnerId)) throw error;
            const wait = record.leaseExpiresAt + this.leaseMarginMs - Date.now();
            logger.warn({ runner: this.runnerId, run: handle, waitMs: Math.max(0, wait) },
                'Remote runner unreachable; waiting out the ordinary lease grace period without confirming removal');
            if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
            if (record.removed || this.connection.reapedRun(handle)) return;
            if (await this.runnerRevoked(this.runnerId)) throw error;
            return 'lease_elapsed';
        } finally {
            // An unconfirmed attached run stays charged in the durable admission ledger.
            this.records.delete(handle);
        }
    }
}

/** The runtime of a `remote` runner definition: the enrolled runner its id names, unless its settings name another. */
export function remoteRunnerRuntimeFor(runner: Pick<AgentRunnerDefinition, 'id' | 'settings'>, environment: NodeJS.ProcessEnv): RemoteRunnerRuntime {
    return new RemoteRunnerRuntime({ runnerId: String(runner.settings?.[REMOTE_RUNNER_ID_SETTING] ?? runner.id), definitionId: runner.id, environment,
        serviceEnforcesAllowlist: runner.settings?.PROPR_RUNNER_SERVICE_ALLOWLIST === '1' });
}

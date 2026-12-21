import { assertNativeLogAdmission } from '../../diagnostics/managedLogRuntime.js';
import { spriteEnvironmentCredential, type SpriteCredentialStore } from './sprites/spriteCredentials.js';
import { extensionLaunchForRun } from '../../extensions/extensionLaunchContext.js';
import { extensionLaunchRefusal } from './extensionCapabilities.js';
import { randomUUID } from 'node:crypto';
import type { ExecutionResult } from '../../claude/docker/dockerExecutor.js';
import { getExecutionOwnershipContext } from '../../claude/docker/dockerExecutionOwnership.js';
import { admitCostExecution, refuseCostExecution } from '../../claude/docker/dockerCostCap.js';
import { AGENT_EGRESS_RESTRICTED_ENV } from '../../network/egressAllowlist.js';
import { currentNetworkEgressDiagnostics } from '../../network/egressExecution.js';
import { WORKSPACE_TRANSPORT_RESULT_DIR } from '../../git/workspaceTransportScript.js';
import { AgentRunStoppedError, LazyOutputStreams, type AgentRunOptions } from './dockerRuntime.js';
import { SPRITES_AGENT_TYPES, spritesCliVersionRefusal } from './sprites/spritesCliVersions.js';
import { readResultV2 } from './sprites/spritesV2.js';
import { execute } from './sprites/spritesExecution.js';
import { AgentRunInterruptedBeforeStartError } from './remoteRunStop.js';
import { applySpriteNetworkPolicy, spriteNetworkPolicy, SPRITES_RESTRICTED_NETWORK_ENFORCEMENT } from './sprites/spritesNetwork.js';
import { SpritePool, startupStep, type Slot, type SpriteClient } from './sprites/spritesProvisioning.js';
import type { SpritePackageSource } from './sprites/spritesPackageBase.js';
import { remoteRuntimePackageSource } from './agentRuntimeRemotePackages.js';
import { detectSpritePackageBase } from './agentRuntimePackageBases.js';
import { prepareSpriteRun, spriteInbox, spriteRunWorkdir, unsupportedMount, validateSpriteRun } from './sprites/spritesRun.js';
import type { AgentRunConfigSelection, AgentRunConfigSpec, AgentRunHandle, AgentRunLiveness, AgentRunSpec, AgentRuntime, AgentRuntimeCapacity } from './types.js';
import { spriteCapacityConfig } from '@propr/shared';
import { spriteExecutionHandle, removeSpriteExecution, spritesRuntimeAdmission } from './sprites/spritesAdmission.js';
import type { RemoteLoginProcess, RemoteLoginRequest } from './remoteLogin.js';
import logger from '../../utils/logger.js';
import { LiveOutputLog } from '../impl/utils/liveOutputLog.js';
import { SpriteInventory, type SpritePoolRedis } from './sprites/spritesInventory.js';
import { isSpritesMcpForwardUrl, spritesMcpForwardTarget, type SpritesMcpForwardTarget } from './sprites/spritesMcpForwardConfig.js';
import type { SpritesMcpForward } from './sprites/spritesMcpForward.js';

/**
 * The per-run SSH reverse forward a run needs: for a ProPR MCP grant over the
 * forward, or for an extension gateway on the forward listener (URL MCP servers
 * of a run without a public MCP URL, which may carry no ProPR MCP grant).
 */
function mcpForwardTarget(spec: AgentRunSpec, environment: NodeJS.ProcessEnv, gatewayUrl?: string): SpritesMcpForwardTarget | undefined {
    const grant = spec.mcpGrant?.transport === 'ssh-reverse-forward' ? spec.mcpGrant : undefined;
    const gateway = gatewayUrl && isSpritesMcpForwardUrl(gatewayUrl) ? gatewayUrl : undefined;
    if (!grant && !gateway) return undefined;
    const target = spritesMcpForwardTarget(environment);
    if ('reason' in target) throw new Error(`Sprites cannot start the ProPR MCP SSH reverse forward: ${target.reason}`);
    if (grant && grant.url !== target.url) throw new Error('The ProPR MCP grant URL does not match the Sprites SSH reverse forward listener');
    if (gateway && gateway.replace(/\/+$/, '') !== target.url.replace(/\/api\/mcp$/, '/api/extensions/mcp')) {
        throw new Error('The extension gateway URL does not match the Sprites SSH reverse forward listener');
    }
    return target;
}


// Operator catalog executables are not part of a Sprite: those servers stay refused (explicit) or dropped (auto-applied).
const SPRITES_EXTENSION_CAPABILITIES = Object.freeze({ skills: true, remoteMcp: true, packageMcp: true, catalogMcp: false });

/**
 * How long a finished run keeps its Sprite checked out for the caller to read or recover its
 * result. A kept Sprite holds a pool slot and its renewed lease (it is `inUse`, which blocks
 * Remove Sprites), so it is given back on its own after `unreleasedMs`, or `retainedMs` once
 * the caller retains it, if nobody releases it first (issue #4207).
 */
export type SpriteRunRetention = { unreleasedMs: number; retainedMs: number };
export const SPRITE_RUN_RETENTION: Readonly<SpriteRunRetention> = Object.freeze({ unreleasedMs: 10 * 60_000, retainedMs: 30 * 60_000 });

export class SpritesRuntime implements AgentRuntime<AgentRunOptions, ExecutionResult> {
    readonly kind = 'sprites';
    // Skill bundles travel with the run's upload and URL MCP servers through the extension gateway.
    // Runtime packages and package servers are installed while the Sprite is provisioned, in its clean checkpoint.
    static readonly capabilities = { extensions: SPRITES_EXTENSION_CAPABILITIES, supportsRuntimePackages: true, supportsBindMounts: false, supportsRestrictedNetwork: true,
        restrictedNetworkEnforcement: SPRITES_RESTRICTED_NETWORK_ENFORCEMENT, supportsMcpPrivateNetwork: false,
        supportsMcpReachableUrl: true, supportsMcpReverseForward: true, reattach: false, workspaceTransports: ['clone', 'none'] as const };
    readonly capabilities = SpritesRuntime.capabilities;
    readonly unsupportedMount = unsupportedMount;
    private readonly pools = new Map<string, Promise<SpritePool>>();
    /** The shared task pool inventory of each pool (none for an embedded client without one). */
    private readonly inventories = new Map<string, SpriteInventory | undefined>();
    /** How long a finished run that nobody released keeps its Sprite (tests shorten it). */
    retention: SpriteRunRetention = SPRITE_RUN_RETENTION;
    private closing?: Promise<void>;
    private readonly retiring = new Set<Promise<void>>();
    private startupRetry?: NodeJS.Timeout;

    /** Admitted at dispatch; see `spritesRuntimeAdmission`. */
    readonly admission = spritesRuntimeAdmission(async () => {
        const { identity } = await this.credential();
        if (!identity) throw new Error('Sprites admission needs a configured token');
        return identity;
    }, async () => (await this.getPool(await this.requireToken())).listTaskSprites(), handle => this.removeExecution(handle));

    private async credential() {
        if (!this.credentials) return spriteEnvironmentCredential(this.environment);
        const credential = await (await this.credentials()).current();
        // Drain old local warm pools with their own SDK. Checked-out slots retain
        // their client and lease; release on a closed pool deletes the old Sprite.
        for (const [token, pool] of this.pools) {
            if (token === credential.token) continue;
            this.pools.delete(token); this.inventories.delete(token);
            const close = pool.then(old => old.close()).catch(() => logger.warn('Could not retire a previous Sprite pool'));
            this.retiring.add(close);
            void close.finally(() => this.retiring.delete(close));
        }
        return credential;
    }
    private async removeExecution(handle: string) {
        const remove = async (token: string, raw: string) => removeSpriteExecution(await this.sdk(token), raw);
        if (this.credentials) return (await this.credentials()).recover(handle, remove);
        return remove(await this.requireToken(), handle);
    }

    private async sdk(token: string): Promise<SpriteClient> {
        process.env.SPRITES_CLIENT_SIGNALS ??= '0';
        const client = this.client;
        return typeof client === 'function' ? await client(token) : client ?? new (await import('@fly/sprites')).SpritesClient(token);
    }

    private async requireToken() {
        const { token } = await this.credential();
        if (!token) throw new Error('Sprites admission needs SPRITES_TOKEN or PROPR_SPRITES_TOKEN to identify and reach the runner');
        return token;
    }

    private readonly loadPackages: SpritePackageSource;
    private readonly credentials?: () => Promise<SpriteCredentialStore>;
    constructor(private readonly client?: SpriteClient | ((token: string) => Promise<SpriteClient>), private readonly environment = process.env,
        private readonly poolRedis?: SpritePoolRedis,
        // Sprites have no image: the list Sprites accepted is installed while provisioning. It is
        // re-checked against the Sprite base image's package index (Ubuntu, detected from each new
        // Sprite) before a Sprite is provisioned with it, not when a warm Sprite's checkpoint has it.
        // Each new Sprite also reports its distribution and apt sources (`detectBase`).
        options: SpritePackageSource | { loadPackages?: SpritePackageSource; credentials?: () => Promise<SpriteCredentialStore> } = {}) {
        const supplied = typeof options === 'function' ? { loadPackages: options } : options;
        this.loadPackages = supplied.loadPackages ?? Object.assign(remoteRuntimePackageSource('sprites'), { detectBase: detectSpritePackageBase });
        this.credentials = supplied.credentials;
    }

    /**
     * Inferred from the task pool size: the Settings override (Redis), else `PROPR_SPRITES_MAX` or the
     * default, within the token maximum. `used` is the task Sprites the shared pool counts. Without a
     * token, or before the pool can be reached, the environment's pool size.
     */
    async capacity(): Promise<AgentRuntimeCapacity> {
        const { token } = await this.credential();
        if (token && !this.closing) {
            try {
                await this.getPool(token);
                const pooled = await this.inventories.get(token)?.capacity();
                if (pooled) return pooled;
            } catch (error) {
                logger.debug({ error: String(error) }, 'Sprite pool unavailable; inferring the Sprites limit from the environment');
            }
        }
        const { poolSize } = spriteCapacityConfig(this.environment);
        return { limit: poolSize, source: `task pool size ${poolSize} (PROPR_SPRITES_MAX or the default, within PROPR_SPRITES_TOKEN_MAX)` };
    }

    close(): Promise<void> {
        clearTimeout(this.startupRetry);
        return this.closing ??= Promise.allSettled([...this.retiring, ...[...this.pools.values()].map(async pool => (await pool).close())]).then(() => {});
    }

    unsupportedAgentConfig(config: AgentRunConfigSelection | null, spec: AgentRunConfigSpec) {
        const type = spec.profile.agentType;
        if (!SPRITES_AGENT_TYPES.includes(type)) return `unsupported agent type ${type}`;
        return spritesCliVersionRefusal({ ...config, type });
    }

    async initialize() {
        try {
            const { token } = await this.credential();
            if (!token || this.closing) return;
            await this.getPool(token);
        }
        catch {
            logger.warn('Sprite pool initialization failed. Will retry in five minutes or at the next launch.');
            if (!this.closing) this.startupRetry = setTimeout(() => void this.initialize(), 5 * 60_000).unref();
        }
    }

    async inspectTaskLiveness(taskId: string): Promise<AgentRunLiveness> {
        const { token } = await this.credential();
        if (!token || this.closing) return 'unavailable';
        const cwd = spriteRunWorkdir(taskId);
        return startupStep(AbortSignal.timeout(30_000), async () => {
            const pool = await this.getPool(token);
            const sprites = await pool.listTaskSprites();
            if (!sprites) return 'unavailable';
            const lists = await Promise.allSettled(sprites.map(sprite => sprite.listSessions()));
            let liveness: AgentRunLiveness = 'not_found';
            for (const list of lists) {
                if (list.status === 'rejected') { liveness = 'unavailable'; continue; }
                // A detached session can remain live without an active connection.
                for (const session of list.value) {
                    if (session.tty) continue;
                    if (session.workdir === cwd) return 'running';
                    // Older launches shared the inbox and cannot be attributed to a task.
                    if (session.workdir === spriteInbox) liveness = 'unavailable';
                }
            }
            return liveness;
        });
    }

    private getPool(token: string): Promise<SpritePool> {
        if (this.closing) return Promise.reject(new Error('Sprites runtime is closed'));
        let pool = this.pools.get(token);
        if (!pool) {
            const load = async () => {
                const sdk = await this.sdk(token);
                // Embedded clients can supply an already managed Sprite (including the live smoke test).
                const inventory = sdk.listAllSprites && sdk.getSprite
                    ? await SpriteInventory.open({ listAllSprites: sdk.listAllSprites.bind(sdk), getSprite: sdk.getSprite.bind(sdk),
                        deleteSprite: sdk.deleteSprite.bind(sdk) }, this.environment, this.poolRedis, Boolean(this.credentials))
                    : undefined;
                if (this.pools.get(token) === pool) this.inventories.set(token, inventory);
                return new SpritePool(sdk, inventory, this.loadPackages);
            };
            pool = load();
            this.pools.set(token, pool);
            void pool.catch(() => { if (this.pools.get(token) === pool) this.pools.delete(token); });
        }
        return pool;
    }

    /**
     * An interactive provider login on the temporary Sprite reserved for logins.
     * The Sprite is deleted when the returned process is closed.
     */
    async startLogin(request: RemoteLoginRequest): Promise<RemoteLoginProcess> {
        const token = await this.requireToken();
        if (this.closing) throw new Error('Sprites runtime is closed');
        if (!SPRITES_AGENT_TYPES.includes(request.agentType)) throw new Error(`Sprites cannot run the ${request.agentType} login`);
        process.env.SPRITES_CLIENT_SIGNALS ??= '0';
        const pool = await startupStep(request.signal, () => this.getPool(token));
        request.onProgress?.('Preparing a Sprite for the login (a new Sprite takes a few minutes to provision)…');
        const { startSpriteLogin } = await import('./sprites/spritesLogin.js');
        return startSpriteLogin(pool, request);
    }

    start(spec: AgentRunSpec, options: AgentRunOptions = {}): AgentRunHandle<ExecutionResult> {
        // Library items arrive filtered for this runtime; refuse a launch that still carries a class it cannot apply.
        const extension = extensionLaunchForRun(this.kind, [], { ...options, agentRun: { spec } });
        const extensionRefusal = extension && extensionLaunchRefusal(this, extension.requires);
        if (extensionRefusal) throw extensionRefusal;
        assertNativeLogAdmission(options.diagnostics);
        if (!this.credentials && !spriteEnvironmentCredential(this.environment).token) throw new Error('Set SPRITES_TOKEN or PROPR_SPRITES_TOKEN in the worker environment to run agents on Sprites. On Fly, the variable must reach the ProPR app container. Rerun propr deploy fly after adding it as an app secret.');
        // Named networks, private MCP endpoints and malformed policies stay refused.
        // URL MCP servers go through the extension gateway: a restricted Sprite allows its host too.
        const networkPolicy = spriteNetworkPolicy(spec, extension?.gatewayUrl ? [extension.gatewayUrl] : []);
        const forwardTarget = mcpForwardTarget(spec, this.environment, extension?.gatewayUrl);
        process.env.SPRITES_CLIENT_SIGNALS ??= '0';
        if (this.closing) throw new Error('Sprites runtime is closed');
        let pool: ReturnType<SpritesRuntime['getPool']> | undefined;
        options = { ...options, extraEnvVars: { ...options.extraEnvVars } };
        const envDefaults = networkPolicy ? AGENT_EGRESS_RESTRICTED_ENV[spec.profile.agentType] : undefined;
        const diagnostics: string[] = [];
        const egressDiagnostics = currentNetworkEgressDiagnostics();
        const recordDiagnostic = (message: string) => {
            diagnostics.push(message);
            egressDiagnostics?.push(message);
        };
        const cancellation = new AbortController();
        // A goal-boundary interrupt of a started agent: it is signalled and the run returns its results.
        const interruption = new AbortController();
        const ownership = getExecutionOwnershipContext()?.signal;
        let signal = AbortSignal.any([cancellation.signal,
            ...(options.signal ? [options.signal] : []), ...(ownership ? [ownership] : [])]);
        const output = new LazyOutputStreams();
        const announce = (message: string) => {
            output.write('stderr', message + '\n');
            if (options.taskId && options.streamToRedis) {
                const log = new LiveOutputLog(options.taskId);
                log.append(message + '\n', 'stderr');
                void log.close().catch(() => {});
            }
        };
        let slot: Slot | undefined;
        let released: Promise<void> | undefined;
        const reads = new Set<Promise<Buffer | null>>();
        const readDeadline = new AbortController();
        let commit: (() => Promise<void>) | undefined;
        let settled = false;
        const result = (async () => {
            const refusal = await startupStep(signal, () => admitCostExecution('sprites', [], { ...options, agentRun: { spec } }));
            if (refusal) return refuseCostExecution(refusal, options.preserveOutputOnTimeout ?? false);
            const inputPath = `${spriteRunWorkdir(options.taskId)}/${randomUUID()}.json`;
            const credential = await this.credential();
            const { token } = credential;
            if (!token) throw new Error('Connect a Sprites token in Settings → Maintenance → Agent runtime.');
            pool = this.getPool(token);
            const launch = { spec, options, token, inputPath, skillFiles: extension?.skillFiles };
            const validated = validateSpriteRun(launch, envDefaults);
            const ready = await startupStep(signal, () => pool!);
            const { sprite, version, prepared, checkedOutAt, queueMs, provisioningMs, restoreMs, packageInstallMs, packageServerInstallMs } = await startupStep(signal, async () => {
                let waitIndex = -1;
                const acquired = await ready.acquire(signal, { onWaiting(message) {
                    if (waitIndex < 0) waitIndex = diagnostics.length;
                    diagnostics[waitIndex] = message;
                    announce(message);
                    logger.info({ taskId: options.taskId, run: spec.name }, message);
                } }, extension?.packageInstall);
                const checkedOutAt = Date.now();
                if (acquired.lease) signal = AbortSignal.any([signal, acquired.lease]);
                if (waitIndex >= 0) diagnostics.splice(waitIndex, 1);
                // Admission: record which Sprite this run executes on before anything reaches it.
                const admission = options.executionAdmission;
                if (admission) {
                    signal = AbortSignal.any([signal, admission.signal]);
                    await startupStep(signal, async () => {
                        const raw = spriteExecutionHandle(acquired.sprite.name, inputPath);
                        // Before Settings is used, legacy environment-only handles stay compatible.
                        if (this.credentials && credential.revision) await (await this.credentials()).attach(raw, token, signal, handle => admission.attach(handle));
                        else await admission.attach(raw);
                    })
                        .catch(error => { ready.releaseInBackground(acquired); throw error; });
                }
                let prepared: ReturnType<typeof prepareSpriteRun> | undefined;
                try {
                    if (networkPolicy) {
                        await startupStep(AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
                            () => applySpriteNetworkPolicy(acquired.sprite, networkPolicy, acquired.version));
                        acquired.restricted = { policy: networkPolicy, run: spec.name, recordDiagnostic };
                    }
                    signal.throwIfAborted();
                    // The physical launch boundary: revalidates the library items and activates the run's gateway grant.
                    if (extension) await startupStep(signal, () => extension.beforeLaunch());
                    const payload = prepareSpriteRun(launch, validated, envDefaults);
                    prepared = payload;
                    // The v2 file API creates root-owned parents. Make the exec cwd
                    // as the SDK user first; the sudo launcher reads the root-owned input.
                    if (acquired.version === 2) await startupStep(signal, () => acquired.sprite.execFile('mkdir',
                        ['-m', '700', '--', spriteRunWorkdir(options.taskId)], { cwd: '/', signal, timeout: 30_000 }));
                    await startupStep(AbortSignal.any([signal, AbortSignal.timeout(60_000)]), () => payload.upload(acquired.sprite));
                    signal.throwIfAborted();
                    slot = acquired;
                    return { sprite: acquired.sprite, version: acquired.version, prepared: payload, checkedOutAt, queueMs: acquired.queueMs, provisioningMs: acquired.provisioningMs, restoreMs: acquired.restoreMs,
                        packageInstallMs: acquired.packageInstallMs, packageServerInstallMs: acquired.packageServerInstallMs };
                } catch (error) {
                    // An interrupted policy change or upload can still write to the Sprite.
                    if (prepared || (networkPolicy && !acquired.restricted)) await ready.discard(acquired.sprite);
                    else ready.releaseInBackground(acquired);
                    throw error;
                }
            });
            let forward: SpritesMcpForward | undefined;
            const transportLost = new AbortController();
            try {
                signal.throwIfAborted();
                if (forwardTarget) {
                    // Before the agent starts: its ProPR MCP or extension gateway config names the loopback listener.
                    const starting = import('./sprites/spritesMcpForward.js').then(({ SpritesMcpForward }) => SpritesMcpForward.start({
                        sprite, version, target: forwardTarget, signal, run: spec.name,
                        onLost: error => {
                            diagnostics.push(error.message);
                            announce(error.message);
                            transportLost.abort(error);
                        },
                    }));
                    forward = await startupStep(signal, () => starting).catch(error => {
                        void starting.then(late => late.close(), () => {});
                        throw error;
                    });
                    const message = version === 2 ? 'ProPR MCP transport: ssh-reverse-forward (private Sprites 2 exec stream)'
                        : 'ProPR MCP transport: ssh-reverse-forward (per-run SSH reverse forward through the Sprites proxy)';
                    diagnostics.push(message);
                    announce(message);
                    logger.info({ taskId: options.taskId, run: spec.name, sprite: sprite.name, mcpTransport: 'ssh-reverse-forward' }, message);
                }
                const executionSignal = AbortSignal.any([signal, transportLost.signal, AbortSignal.timeout(options.timeout ?? 300_000)]);
                const executed = await execute(sprite, launch, {
                    output, signal: executionSignal, interrupt: interruption.signal, prepared, onSpawn: () => { commit = () => prepared.commit(sprite); },
                    // Admission fence: the inert session exists before this check; a recovery before it released the holder
                    // (the check fails), a recovery after it finds and kills the session (its start gate opens on nothing).
                    beforeStart: options.executionAdmission ? () => options.executionAdmission!.confirmHeld() : undefined,
                });
                // Before the release restores the checkpoint: runtime home results (Vibe's usage export) the provider's parsers read on the worker.
                if (commit) await prepared.collect(sprite);
                return { ...executed, computeUsage: { runtime: 'sprites', wallTimeMs: Date.now() - checkedOutAt + provisioningMs + restoreMs,
                    queueMs, provisioningMs, restoreMs, ...(packageInstallMs !== undefined && { packageInstallMs }),
                    ...(packageServerInstallMs !== undefined && { packageServerInstallMs }), cpuSeconds: null, peakMemoryBytes: null, avgMemoryBytes: null,
                    costUsd: null, costSource: null } };
            } finally {
                // Torn down with the run: success, failure, cancellation, timeout or a lost reattach.
                await forward?.close();
                if (!commit && slot) {
                    ready.releaseInBackground(slot);
                    slot = undefined;
                }
            }
        })().catch(error => {
            // An interrupt before the agent was spawned ends the run before it does anything.
            if (interruption.signal.aborted && !commit && !(options.signal?.aborted || ownership?.aborted)) {
                throw error instanceof AgentRunInterruptedBeforeStartError ? error : new AgentRunInterruptedBeforeStartError(spec.name, { cause: error });
            }
            throw error;
        }).finally(() => { settled = true; output.end(); });
        let retained = false;
        let releaseTimer: NodeJS.Timeout | undefined;
        const release = () => released ??= (async () => {
            await result.catch(() => {});
            if (!slot) return;
            // Keep the deadline armed even for an explicit release racing an outstanding read.
            await Promise.allSettled(reads);
            clearTimeout(releaseTimer);
            if (readDeadline.signal.aborted) {
                // The SDK read itself cannot be cancelled. Never restore or reuse this Sprite.
                slot.lease?.throwIfAborted();
                return (await pool!).discard(slot.sprite);
            }
            await (await pool!).release(slot, commit);
        })();
        // A finished run's Sprite stays checked out only for a bounded time: a caller that keeps
        // it (an unreturned result) or never releases it must not hold the slot and its lease forever.
        const releaseLater = () => {
            if (released || !slot) return;
            clearTimeout(releaseTimer);
            const after = retained ? this.retention.retainedMs : this.retention.unreleasedMs;
            releaseTimer = setTimeout(() => {
                if (reads.size) readDeadline.abort();
                logger.warn({ run: spec.name, sprite: slot?.sprite.name, afterMs: after }, readDeadline.signal.aborted
                    ? 'Discarding Sprite with overdue result reads' : 'Releasing a finished run\'s Sprite that was never released');
                void release().catch(() => {
                    logger.warn({ run: spec.name }, 'Could not release a finished run\'s Sprite');
                });
            }, after);
            releaseTimer.unref();
        };
        // A rejected run has no result for the caller to retrieve.
        void result.then(releaseLater, () => release()).catch(() => {});
        return {
            get recoveryLocation() { return spec.workspace.mode === 'clone' && slot ? `Sprite ${slot.sprite.name} at /opt/propr/result` : undefined; },
            spec, get stdout() { return output.get('stdout'); }, get stderr() { return output.get('stderr'); },
            wait: () => result, stop: async () => { cancellation.abort(new AgentRunStoppedError(spec.name)); await result.catch(() => {}); },
            interrupt: () => {
                if (settled || cancellation.signal.aborted || interruption.signal.aborted) return;
                interruption.abort();
                // Not spawned yet: never start the agent (a Sprite being acquired or prepared is given back).
                if (!commit) cancellation.abort(new AgentRunInterruptedBeforeStartError(spec.name));
            },
            inspect: async () => ({ name: spec.name, id: slot?.sprite.name, liveness: settled ? 'stopped' : 'running',
                ...(diagnostics.length ? { diagnostics: [...diagnostics] } : {}) }),
            isAlive: async () => !settled,
            readFile: async file => {
                // Only admit reads once a successful run has armed its retention deadline.
                if (spec.workspace.mode !== 'clone' || !slot || slot.lease?.aborted || released || !releaseTimer) return null;
                const name = (['status', 'result.bundle'] as const).find(n => file === WORKSPACE_TRANSPORT_RESULT_DIR + '/' + n);
                if (!name) return null;
                const { sprite, version } = slot;
                const read = startupStep(readDeadline.signal, async () => version === 2
                    ? readResultV2(sprite, name, readDeadline.signal) : sprite.filesystem().readFile('/opt/propr/result/' + name, null));
                reads.add(read);
                try {
                    const content = await read;
                    return readDeadline.signal.aborted || slot.lease?.aborted ? null : content;
                }
                catch (error) {
                    if (readDeadline.signal.aborted || (error as { code?: string }).code === 'ENOENT') return null;
                    throw error;
                }
                finally { reads.delete(read); }
            }, release,
            retain: () => {
                if (retained) return;
                retained = true;
                if (settled) releaseLater();
            },
        };
    }
}

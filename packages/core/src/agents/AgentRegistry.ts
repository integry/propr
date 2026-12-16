import logger from '../utils/logger.js';
import { Agent, AgentConfig } from './types.js';
import { ClaudeAgent } from './impl/ClaudeAgent.js';
import * as configManager from '../config/configManager.js';
import { closeConnection } from '../db/connection.js';
import { shutdownQueue } from '../queue/taskQueue.js';
import { GoalCapabilityProbe, type GoalCapability } from './goalCapabilities.js';
import type { AgentRegistryOperationalStatus } from './agentRegistryTypes.js';
import { SyntheticAgentRegistry, type BeginSyntheticRoutingOptions, type SyntheticRoutingSession } from './SyntheticAgentRegistry.js';
import { createAgentFromConfig } from './createAgentFromConfig.js';
import { isAwaitingWorkerImagePreparation } from './agentCliVersionState.js';
import { instrumentAgentRuntimeEvents } from './agentRuntimeEvent.js';
import { resolveDefaultAgentConfig, resolveUnifiedAgentImage } from './agentImagePreparation.js';
import { dockerAgentRuntimeInUse } from './runtime/runtimeSelection.js';
import { closeAgentImagePreparationQueue, enqueueAgentImagePreparation } from './agentImagePreparationQueue.js';
import { isAgentImageDiskPressureError } from './agentImageBuildCapacity.js';
import { UnifiedBaseImageState, inspectAgentImages, captureRuntimePackageStateVersion, hasRuntimePackageStateChanged } from './agentRegistryRuntimeState.js';
import {
    deferCircuitOpenInspection, inspectUnifiedAgentImageWhileCircuitOpen, mustStayInspectOnly,
    recordUnifiedAgentImageFailure, scheduleUnifiedAgentImageRetry, startUnifiedAgentImageRecovery,
    type CircuitOpenInspectionState, type UnavailableUnifiedAgentImage,
} from './unifiedAgentImageRecovery.js';

export type { AgentRegistryOperationalStatus } from './agentRegistryTypes.js';

const RUNTIME_PACKAGE_STATE_CHECK_INTERVAL_MS = 5000;

export { getUnifiedAgentImageRetryDelay, UNIFIED_AGENT_IMAGE_CIRCUIT_COOLDOWN_MS, UNIFIED_AGENT_IMAGE_RETRY_MAX_ATTEMPTS } from './unifiedAgentImageRecovery.js';

/**
 * AgentRegistry manages the lifecycle of agent instances.
 * It follows the Singleton pattern to ensure a single source of truth
 * for all agent configurations and instances.
 */
export class AgentRegistry {
    private static instance: AgentRegistry;
    private agents: Map<string, Agent> = new Map(); // Map by ID
    private agentsByAlias: Map<string, Agent> = new Map(); // Map by Alias
    private defaultAgentAlias: string | null = null; // From settings.default_agent_alias
    private initialized = false;
    private runtimePackagesUpdatedAt: string | undefined;
    private runtimePackageStateCheckAfter = 0;
    private runtimePackageStateUnavailable = false;
    private pendingRefresh: Promise<void> | null = null;
    private pendingRefreshPreparesImages = false;
    private pendingBackgroundRefresh: Promise<void> | null = null;
    private unavailableUnifiedAgentImage: UnavailableUnifiedAgentImage | null = null;
    private unifiedBaseImage = new UnifiedBaseImageState();
    private unifiedAgentImageRetryTimer: NodeJS.Timeout | null = null;
    private imagePreparationOwner = false;
    private imageRecoveryGeneration = 0;
    private circuitOpenInspection: CircuitOpenInspectionState = { after: 0, pending: null };
    private goalCapabilityProbe = new GoalCapabilityProbe();
    private syntheticAgents = new SyntheticAgentRegistry(this.agents, this.agentsByAlias);

    private constructor() {
        // Private constructor for singleton pattern
    }

    /**
     * Gets the singleton instance of AgentRegistry.
     */
    static getInstance(): AgentRegistry {
        if (!AgentRegistry.instance) {
            AgentRegistry.instance = new AgentRegistry();
        }
        return AgentRegistry.instance;
    }

    /**
     * Reloads configuration from configManager and instantiates agents.
     * This is deliberately read-only with respect to Docker images. Request and
     * task paths may explicitly refresh the registry without starting Docker
     * work; first-use initialization and missing-image recovery use the
     * preparation path below so execution cannot remain permanently degraded.
     */
    refresh({ afterConfigWrite = false }: { afterConfigWrite?: boolean } = {}): Promise<void> {
        if (afterConfigWrite && this.pendingRefresh) {
            // A refresh already in flight may have read the config before the commit.
            const refreshCommittedConfig = () => this.requestRefresh(false);
            return this.pendingRefresh.then(refreshCommittedConfig, refreshCommittedConfig);
        }
        return this.requestRefresh(false);
    }

    /**
     * Prepares missing base and runtime-package images, then refreshes the
     * registry. Only the main worker should call this method in production;
     * API and analysis processes use the worker-owned preparation queue when an
     * image is missing. Ordinary configuration reloads use refresh().
     */
    prepareImagesAndRefresh(): Promise<void> { return this.requestRefresh(true); }

    /** Runs automatic preparation through this registry's backoff and circuit. */
    async recoverImagesAndRefresh(): Promise<void> {
        if (!this.initialized && !this.unavailableUnifiedAgentImage) await this.refresh();
        await this.startWorkerOwnedImageRecovery();
    }

    /**
     * Marks this process as the single owner allowed to prepare Docker images.
     * The main worker sets this before startup preparation; API/analysis
     * processes leave it disabled and use the worker-owned preparation queue.
     */
    setImagePreparationOwner(owner = true): void { this.imagePreparationOwner = owner; }

    private requestRefresh(prepareImages: boolean): Promise<void> {
        if (this.pendingRefresh) {
            if (!prepareImages || this.pendingRefreshPreparesImages) return this.pendingRefresh;
            return this.pendingRefresh.then(() => this.requestRefresh(true));
        }

        this.pendingRefreshPreparesImages = prepareImages;
        const refresh = this.refreshRegistry(prepareImages)
            .finally(() => {
                this.pendingRefresh = null;
                this.pendingRefreshPreparesImages = false;
            });
        this.pendingRefresh = refresh;
        return refresh;
    }

    private async refreshRegistry(prepareImages: boolean): Promise<void> {
        logger.info('Refreshing agent registry...');

        try {
            // Run migration to ensure all agents have version config
            await configManager.migrateAgentConfigs();

            const configs = await configManager.loadAgents({ fresh: true });

            // Load the default_agent_alias from settings
            try {
                const settings = await configManager.loadSettings({ fresh: true });
                this.defaultAgentAlias = (settings as Record<string, unknown>).default_agent_alias as string || null;
            } catch {
                this.defaultAgentAlias = null;
            }

            if (configs.length === 0) {
                // Fallback: Create default Claude agent from ENV vars if no config exists
                logger.info('No agents configured, creating default Claude agent from environment');
                await this.registerDefaultAgent(prepareImages);
                await this.captureRuntimePackageStateVersion();
                this.initialized = true;
                return;
            }

            if (!configs.some(config => config.enabled)) {
                // A non-empty, explicitly disabled configuration is different
                // from an unconfigured installation: there is no execution
                // runtime to prepare. This keeps no-work installations alive
                // without weakening the empty-config default-agent fallback or
                // any startup that has an enabled direct agent.
                this.unifiedBaseImage.track(undefined, undefined);
                this.markUnifiedAgentImageReady('');
                this.agents.clear();
                this.agentsByAlias.clear();
                this.goalCapabilityProbe.clear();
                this.syntheticAgents.clear();
                await this.syntheticAgents.register();
                await this.captureRuntimePackageStateVersion();
                this.initialized = true;
                logger.info(
                    { configuredAgentCount: configs.length },
                    'Agent registry initialized without an execution image because every configured direct agent is disabled',
                );
                return;
            }

            const local = configs.filter(config => config.type !== 'dot');
            const localEnabled = local.some(config => config.enabled);
            const bundleImage = localEnabled ? await this.ensureUnifiedAgentImage(local, prepareImages) : '';
            if (!localEnabled) {
                this.unifiedBaseImage.track(undefined, undefined);
                this.markUnifiedAgentImageReady('');
            }
            if (bundleImage === null) {
                for (const [id, agent] of this.agents) {
                    if (agent.config.type !== 'dot') continue;
                    this.agents.delete(id);
                    this.agentsByAlias.delete(agent.config.alias);
                }
                for (const config of configs.filter(config => config.type === 'dot' && config.enabled)) {
                    if (this.agentsByAlias.has(config.alias)) continue;
                    const agent = this.createAgentFromConfig(config);
                    this.agents.set(config.id, agent);
                    this.agentsByAlias.set(config.alias, agent);
                }
                await this.syntheticAgents.register();
                await this.captureRuntimePackageStateVersion();
                this.initialized = true;
                logger.warn(
                    this.agents.size > 0
                        ? 'Keeping existing agents because the newly configured unified image is unavailable'
                        : 'Agent registry initialized without agents because the unified agent image is unavailable',
                );
                return;
            }

            // Resolve potentially slow image work before replacing the live
            // registry, so a package/version rebuild does not interrupt tasks
            // that can still use the previous image.
            this.agents.clear();
            this.agentsByAlias.clear();
            this.goalCapabilityProbe.clear();
            for (const config of configs) {
                if (!config.enabled) {
                    logger.debug({ agentAlias: config.alias }, 'Skipping disabled agent');
                    continue;
                }

                try {
                    // Validate alias uniqueness before creating
                    if (this.agentsByAlias.has(config.alias)) {
                        logger.error({
                            agentAlias: config.alias,
                            existingId: this.agentsByAlias.get(config.alias)?.config.id,
                            newId: config.id
                        }, 'Duplicate agent alias detected, skipping');
                        continue;
                    }

                    if (config.type !== 'dot') config.dockerImage = bundleImage;
                    const agent = this.createAgentFromConfig(config);
                    if (config.type !== 'dot') instrumentAgentRuntimeEvents(agent);
                    this.agents.set(config.id, agent);
                    this.agentsByAlias.set(config.alias, agent);

                    logger.info({
                        agentId: config.id,
                        agentAlias: config.alias,
                        agentType: config.type,
                        dockerImage: config.dockerImage,
                        cliVersion: config.cliVersionResolved
                    }, 'Agent registered successfully');
                } catch (error) {
                    const err = error as Error;
                    logger.error({
                        error: err.message,
                        agentAlias: config.alias,
                        agentType: config.type
                    }, 'Failed to initialize agent');
                }
            }

            await this.syntheticAgents.register();

            await this.captureRuntimePackageStateVersion();
            this.initialized = true;
            logger.info({
                totalAgents: this.agents.size,
                enabledAgents: Array.from(this.agentsByAlias.keys())
            }, 'Agent registry refreshed successfully');
        } catch (error) {
            const err = error as Error;
            logger.error({ error: err.message }, 'Failed to refresh agent registry, using default agent');

            // Fallback to the default agent only after its image resolves; a
            // failed fallback leaves any previously working registry intact.
            await this.registerDefaultAgent(prepareImages);
            await this.captureRuntimePackageStateVersion();
            this.initialized = true;
        }
    }

    /**
     * Gets an agent by its unique ID.
     */
    getAgentById(id: string): Agent | undefined { return this.agents.get(id); }

    /**
     * Gets an agent by its human-readable alias.
     */
    getAgentByAlias(alias: string): Agent | undefined { return this.agentsByAlias.get(alias); }

    beginRoutingSession(options: BeginSyntheticRoutingOptions): SyntheticRoutingSession { return this.syntheticAgents.begin(options); }

    /**
     * Gets the default agent based on settings, then fallback to 'default' alias or first available.
     * Resolution order:
     * 1. settings.default_agent_alias (configured in UI)
     * 2. Agent with 'default' alias
     * 3. First available (enabled) agent
     */
    getDefaultAgent(): Agent | undefined {
        // First try the configured default agent from settings
        if (this.defaultAgentAlias) {
            const configuredAgent = this.agentsByAlias.get(this.defaultAgentAlias);
            if (configuredAgent) return configuredAgent;
        }

        // Then try to get agent with 'default' alias
        const defaultAgent = this.agentsByAlias.get('default');
        if (defaultAgent) return defaultAgent;

        // No default agent configured — return undefined so callers handle the error explicitly
        return undefined;
    }

    /**
     * Sets the default agent alias (used when syncing from settings).
     */
    setDefaultAgentAlias(alias: string | null): void { this.defaultAgentAlias = alias; }

    /**
     * Gets the current default agent alias from the registry's cached settings.
     */
    getDefaultAgentAlias(): string | null { return this.defaultAgentAlias; }

    /**
     * Gets all registered agent instances.
     */
    getAllAgents(): Agent[] { return Array.from(this.agents.values()); }

    /** Capability-probes the exact configured image using non-inference introspection. */
    async getGoalCapabilities(options: { force?: boolean } = {}): Promise<GoalCapability[]> { return this.goalCapabilityProbe.getAll(this.getAllAgents(), options); }

    /**
     * Gets all agent configurations (including disabled ones from config).
     */
    async getAllConfigs(): Promise<AgentConfig[]> {
        try {
            return await configManager.loadAgents();
        } catch (error) {
            const err = error as Error;
            logger.error({ error: err.message }, 'Failed to load agent configs');
            return [];
        }
    }

    /**
     * Checks if the registry has been initialized.
     */
    isInitialized(): boolean { return this.initialized; }

    getOperationalStatus(): AgentRegistryOperationalStatus {
        if (this.unavailableUnifiedAgentImage) {
            return {
                unifiedAgentImage: {
                    status: 'unavailable',
                    ...this.unavailableUnifiedAgentImage
                }
            };
        }
        return { unifiedAgentImage: { status: 'ready' } };
    }

    async ensureInitialized(): Promise<void> {
        if (!this.initialized) {
            if (this.imagePreparationOwner) {
                await this.prepareImagesAndRefresh();
            } else {
                // API and analysis processes may initialize before the worker
                // has prepared the exact tag. They may request worker-owned
                // preparation, but must never invoke Docker image builds.
                await this.refresh();
                if (this.unavailableUnifiedAgentImage) await this.startWorkerOwnedImageRecovery();
            }
            return;
        }

        // A background refresh clears and repopulates the registry maps. Keep
        // serving the old agents only while their images still exist; if they
        // do not, wait for the in-flight refresh instead of returning an agent
        // whose next `docker run` would attempt an invalid registry pull.
        if (this.pendingBackgroundRefresh) {
            if (this.agents.size === 0 || !(await this.registeredAgentImagesAvailable())) {
                await this.pendingBackgroundRefresh;
            }
            return;
        }

        // Recover missing images, including a registry left empty by a failed
        // first preparation. API/analysis processes never start a Docker build.
        if ((this.agents.size === 0 && this.unavailableUnifiedAgentImage)
            || !(await this.registeredAgentImagesAvailable())) {
            logger.warn('Requesting worker-owned agent image preparation because the execution image is unavailable locally');
            await this.startWorkerOwnedImageRecovery();
            return;
        }

        // Registered agents still run on their derived runtime image, but every
        // later refresh and runtime-package rebuild needs the base bundle. Rebuild
        // it in the background so a pruned base does not block execution.
        if (!(await this.unifiedBaseImage.isAvailable())) {
            logger.warn({ imageTag: this.unifiedBaseImage.image }, 'Requesting worker-owned agent image preparation because the unified base image was removed');
            void this.startWorkerOwnedImageRecovery();
        }

        // A failed replacement configuration can leave retained agents serving
        // an older, still-available image while the recovery circuit is open.
        // Keep them available and run the throttled inspect-only check in the
        // background so a worker-prepared image can still clear the circuit.
        if (this.unavailableUnifiedAgentImage?.circuitBreakerOpen) {
            void this.startWorkerOwnedImageRecovery();
        }

        const now = Date.now();
        if (now < this.runtimePackageStateCheckAfter) return;
        this.runtimePackageStateCheckAfter = now + RUNTIME_PACKAGE_STATE_CHECK_INTERVAL_MS;
        if (this.pendingBackgroundRefresh || !(await this.hasRuntimePackageStateChanged())) return;
        logger.info('Refreshing agent registry in the background because agent runtime package state changed');
        this.pendingBackgroundRefresh = this.refresh()
            .catch(error => {
                logger.error({ error: (error as Error).message }, 'Background agent registry refresh failed');
            })
            .finally(() => {
                this.pendingBackgroundRefresh = null;
            });
    }

    private async registeredAgentImagesAvailable(): Promise<boolean> {
        // Only Docker agents have an image to lose; Sprites agents never touch Docker.
        const images = [...new Set([...this.agents.values()]
            .filter(agent => dockerAgentRuntimeInUse([agent.config]))
            .map(agent => agent.config.dockerImage)
            .filter(Boolean))];
        return inspectAgentImages(images);
    }

    isImageRecoveryPending(): boolean { return !!this.pendingBackgroundRefresh; }

    async waitForPendingRefresh(): Promise<void> { await this.pendingBackgroundRefresh; }

    /**
     * Throttled, inspect-only availability check for callers that are blocked
     * on a missing image. It never enqueues preparation and never starts a
     * Docker build, so an image repaired by another process can clear this
     * process's failure without bypassing the recovery circuit.
     */
    inspectAgentImageAvailability(): Promise<void> { return this.initialized && !this.unavailableUnifiedAgentImage ? Promise.resolve() : inspectUnifiedAgentImageWhileCircuitOpen(this.circuitOpenInspection, this.pendingBackgroundRefresh, () => this.refresh()); }

    private async captureRuntimePackageStateVersion(): Promise<void> {
        await captureRuntimePackageStateVersion((updatedAt, unavailable) => {
            this.runtimePackagesUpdatedAt = updatedAt;
            this.runtimePackageStateUnavailable = unavailable;
        });
    }

    private async hasRuntimePackageStateChanged(): Promise<boolean> {
        return hasRuntimePackageStateChanged(
            this.runtimePackagesUpdatedAt,
            this.runtimePackageStateUnavailable,
            value => { this.runtimePackageStateUnavailable = value; },
        );
    }

    private async ensureUnifiedAgentImage(configs: AgentConfig[], prepareImages: boolean): Promise<string | null> {
        const result = await resolveUnifiedAgentImage(configs, prepareImages);
        if (!result.image) {
            const error = result.error || 'Unified agent image is unavailable';
            // Until the worker has prepared a newly configured image, non-owner
            // processes see it as missing: that is expected, not an error.
            if (!prepareImages && isAwaitingWorkerImagePreparation(error)) {
                logger.info({ reason: error, imageTag: result.imageTag }, 'Unified agent image is still being prepared by the worker; keeping the previously prepared image');
            } else {
                logger.error({ error, imageTag: result.imageTag }, 'Failed to resolve unified agent image');
            }
            this.recordUnavailableUnifiedAgentImage(result.imageTag, error, prepareImages || !!this.pendingBackgroundRefresh);
            return null;
        }
        this.unifiedBaseImage.track(result.imageTag, result.image);
        return this.markUnifiedAgentImageReady(result.image);
    }

    private markUnifiedAgentImageReady(image: string): string { this.imageRecoveryGeneration += 1; this.clearUnifiedAgentImageRetry(); this.unavailableUnifiedAgentImage = null; return image; }

    /**
     * Request a single worker-owned preparation and refresh this process after
     * the worker reports completion. The deterministic BullMQ job ID coalesces
     * callers across API/analysis processes.
     */
    private scheduleUnifiedAgentImageRetry(): void {
        scheduleUnifiedAgentImageRetry({
            unavailable: this.unavailableUnifiedAgentImage,
            retryTimer: this.unifiedAgentImageRetryTimer,
            startRecovery: fromTimer => this.startWorkerOwnedImageRecovery(fromTimer),
            setRetryTimer: timer => { this.unifiedAgentImageRetryTimer = timer; },
        });
    }

    private startWorkerOwnedImageRecovery(fromTimer = false): Promise<void> {
        // A circuit opened by transient failures reopens for a fresh attempt
        // once its cooldown has elapsed; disk pressure keeps it closed.
        if (mustStayInspectOnly(this.unavailableUnifiedAgentImage)) return inspectUnifiedAgentImageWhileCircuitOpen(this.circuitOpenInspection, this.pendingBackgroundRefresh, () => this.refresh());
        const firstAgent = this.agents.values().next().value as Agent | undefined;
        const imageTag = this.unavailableUnifiedAgentImage?.imageTag || this.unifiedBaseImage.image || firstAgent?.config.dockerImage;
        const generation = this.imageRecoveryGeneration;
        return startUnifiedAgentImageRecovery({
            fromTimer,
            scheduleRetry: () => this.scheduleUnifiedAgentImageRetry(),
            unavailable: this.unavailableUnifiedAgentImage,
            pendingBackgroundRefresh: this.pendingBackgroundRefresh,
            imageTag,
            isCurrent: () => generation === this.imageRecoveryGeneration,
            clearRetry: () => this.clearUnifiedAgentImageRetry(),
            enqueuePreparation: this.imagePreparationOwner
                ? () => this.prepareImagesAndRefresh() : enqueueAgentImagePreparation,
            refresh: () => this.imagePreparationOwner ? Promise.resolve() : this.refresh(),
            recordFailure: (failedImageTag, error) => this.recordUnavailableUnifiedAgentImage(failedImageTag, error),
            setPendingBackgroundRefresh: promise => { this.pendingBackgroundRefresh = promise; },
        });
    }

    private clearUnifiedAgentImageRetry(): void { if (this.unifiedAgentImageRetryTimer) clearTimeout(this.unifiedAgentImageRetryTimer); this.unifiedAgentImageRetryTimer = null; }

    createAgentFromConfig(config: AgentConfig): Agent { return createAgentFromConfig(config); }

    private async registerDefaultAgent(prepareImages: boolean): Promise<void> {
        const result = await resolveDefaultAgentConfig(prepareImages);
        if (!result.config) {
            const error = result.error || 'Default agent image is unavailable';
            this.recordUnavailableUnifiedAgentImage(result.imageTag, error, prepareImages || !!this.pendingBackgroundRefresh);
            if (!prepareImages && isAwaitingWorkerImagePreparation(error)) {
                logger.info({ dockerImage: result.imageTag, reason: error }, 'Default Claude agent image is still being prepared by the worker');
            } else {
                logger.error({ dockerImage: result.imageTag, error }, 'Failed to resolve default Claude agent image');
            }
            return;
        }

        this.unifiedBaseImage.track(result.imageTag, result.config.dockerImage);
        this.markUnifiedAgentImageReady(result.config.dockerImage || '');
        this.agents.clear();
        this.agentsByAlias.clear();
        this.goalCapabilityProbe.clear();
        const agent = instrumentAgentRuntimeEvents(new ClaudeAgent(result.config));
        this.agents.set(result.config.id, agent);
        this.agentsByAlias.set(result.config.alias, agent);

        await this.syntheticAgents.register();

        logger.info({
            agentId: result.config.id,
            agentAlias: result.config.alias,
            dockerImage: result.config.dockerImage
        }, 'Default Claude agent registered');
    }

    private recordUnavailableUnifiedAgentImage(imageTag: string | undefined, error: string, attemptFailed = true): void {
        if (this.unavailableUnifiedAgentImage?.imageTag !== imageTag) this.imageRecoveryGeneration += 1;
        const diskPressure = isAgentImageDiskPressureError(error);
        const result = recordUnifiedAgentImageFailure({
            previous: this.unavailableUnifiedAgentImage,
            imageTag,
            error,
            diskPressure,
            attemptFailed,
        });
        this.clearUnifiedAgentImageRetry();
        this.unavailableUnifiedAgentImage = result.state;
        deferCircuitOpenInspection(this.circuitOpenInspection);
        // Scheduling arms the retry backoff, or the bounded cooldown that
        // half-opens a circuit opened by transient failures; an open circuit
        // that requires operator action stays closed to new attempts.
        this.scheduleUnifiedAgentImageRetry();
    }

    /**
     * Clean up resources and connections.
     * Should be called during shutdown or test cleanup.
     */
    async destroy(): Promise<void> {
        try {
            this.clearUnifiedAgentImageRetry();
            // Clear agents and state
            this.agents.clear();
            this.agentsByAlias.clear();
            this.syntheticAgents.clear();
            this.initialized = false;

            // Close database connection
            await closeConnection();

            // Shutdown queues and Redis connections
            await shutdownQueue();
            await closeAgentImagePreparationQueue();

            logger.debug('AgentRegistry destroyed and cleaned up');
        } catch (error) {
            const err = error as Error;
            logger.error({ error: err.message }, 'Error during AgentRegistry cleanup');
            throw err;
        }
    }

    /**
     * Reset the singleton instance (for testing).
     * This will force a new instance to be created on next getInstance() call.
     */
    static async resetInstance(): Promise<void> {
        if (AgentRegistry.instance) {
            // Clean up the existing instance
            try {
                await AgentRegistry.instance.destroy();
            } catch (err) {
                const error = err as Error;
                logger.error({ error: error.message }, 'Error destroying AgentRegistry instance');
                throw err;
            }
        }
        AgentRegistry.instance = undefined as unknown as AgentRegistry;
    }
}

// Export singleton instance getter for convenience
export const getAgentRegistry = (): AgentRegistry => AgentRegistry.getInstance();

import { SpritesRuntime, getAgentRuntime, closeAgentRuntimes, preventWithdrawnJob } from '@propr/core';
import { prepareWorktreeHost } from './gitDirectoryTrust.js';
import { waitForDockerApiAtStartup } from './workerDockerReadiness.js';
import { enforceInstanceNetworkPolicyOutsideRuns } from './jobs/networkEgressSafetyNet.js';
import { startUsageTipsSelectionRunner } from './usageTipsSelectionRunner.js';
import 'dotenv/config';
import { DelayedError, Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { GITHUB_ISSUE_QUEUE_NAME, closeStateManager, createWorker, getStateManager, runMigrations } from '@propr/core';
import { generateCorrelationId, logger, reconcileEpicExecutionQueues, startEgressProxySweeper } from '@propr/core';
import { AgentRegistry, areAllChecksPassing, getCurrentPRHead, getCheckRunsStatusForRepo, publishAgentIntakeReadiness, type AgentIntakeReadiness } from '@propr/core';
import { loadAiPrimaryTag, loadSettings, loadSettingsFromConfig, bootstrapEnvironmentSettings, detectBotUsername } from '@propr/core';
import { setUltrafixDeps, startIdleShutdownListener, validateAttachmentBaseUrlConfig } from '@propr/core';
import {
    AGENT_RUNTIME_BUILD_QUEUE_NAME,
    buildAgentRuntimePackageProfile,
    type AgentRuntimeBuildJobData
} from '@propr/core';
import {
    AGENT_IMAGE_PREPARATION_QUEUE_NAME,
    createAgentImagePreparationQueue,
    abortAgentImageBuildsForShutdown, closeAgentImageBuildLock,
    type AgentImagePreparationJobData,
} from '@propr/core';
import { setCheckRunDeps } from './jobs/ultrafixLoopContinuation.js';
import { createUltrafixDeps } from './jobs/ultrafixBootstrap.js';
import { processGitHubIssueJob } from './jobs/processGitHubIssueJob.js';
import { processPullRequestCommentJob } from './jobs/processPullRequestCommentJob.js';
import { processTaskImportJob } from './jobs/processTaskImportJob.js';
import { processSystemTaskJob } from './jobs/processSystemTaskJob.js';
import { processMergeConflictJob } from './jobs/processMergeConflictJob.js';
import { processGoalJob } from './jobs/processGoalJob.js';
import { processAgentRunJob } from './jobs/processAgentRunJob.js';
import { processAgentActionJob } from './jobs/processAgentActionJob.js';
import { createConfiguredMainWorker, type MainWorker } from './workerFactory.js';
import { resolveWorkerConcurrency } from './workerConcurrency.js';
import { attachPRCommentTaskStateFinalizers, type PRCommentTaskStateFinalizers } from './jobs/prCommentTaskStateFinalizers.js';
import { checkWorkerIntakeReadiness } from './workerIntakeReadiness.js';
import { startWorkerTaskStateRecovery } from './workerTaskStateRecovery.js';
import { ultrafixFailedStepFinalizerOptions } from './jobs/ultrafixFailedStepFinalizer.js';
import { getTaskReplacementService } from './taskReplacement/index.js';
import { recoverNonterminalGoals } from './goalRecovery.js';
import { reconcileFollowupCiSuspensions } from './jobs/followupCiSuspension.js';
import { recoverFollowupHandoffsAndClosedHolds } from './jobs/closedPullRequestHandoffs.js';
import { cancelClosedPullRequestValidation } from './jobs/closedPullRequestCiCancellation.js';
import { prepareAgentRegistryAtStartup, processAgentImagePreparationJob, refreshAgentRegistryForConfigUpdate, startAgentImageWatchdog } from './workerAgentPreparation.js';

process.on('uncaughtException', (error: Error) => {
    logger.fatal({ error: error.message, stack: error.stack }, 'Uncaught exception in worker');
    process.exit(1);
});

process.on('unhandledRejection', (reason: unknown) => {
    logger.fatal({ reason }, 'Unhandled rejection in worker');
    process.exit(1);
});

const AI_PROCESSING_TAG = process.env.AI_PROCESSING_TAG || 'AI-processing';
const AI_DONE_TAG = process.env.AI_DONE_TAG || 'AI-done';

// Redis channel for real-time config update notifications
const CONFIG_EVENT_CHANNEL = 'system:config:events';

async function resetWorkerQueues(): Promise<void> {
    logger.info('Resetting worker queue data...');

    try {
        const redis = new Redis({
            host: process.env.REDIS_HOST || '127.0.0.1',
            port: parseInt(process.env.REDIS_PORT || '6379', 10),
            maxRetriesPerRequest: null,
            enableReadyCheck: false,
        });

        const queueName = GITHUB_ISSUE_QUEUE_NAME;
        const keys = await redis.keys(`bull:${queueName}:*`);

        if (keys.length > 0) {
            logger.info({
                queueName,
                keysCount: keys.length
            }, 'Found worker queue keys to delete');

            await redis.del(...keys);

            logger.info({
                queueName,
                deletedKeys: keys.length
            }, 'Successfully cleared all worker queue data');
        } else {
            logger.info({ queueName }, 'No worker queue data found to clear');
        }

        await redis.quit();

    } catch (error) {
        const err = error as Error;
        logger.error({ error: err.message }, 'Failed to reset worker queue data');
        throw error;
    }
}

interface WorkerOptions {
    reset?: boolean;
    help?: boolean;
    /** Install the standalone SIGINT/SIGTERM handlers that close and exit (default true). */
    installSignalHandlers?: boolean;
    /** Aborts startup (the agent image readiness wait) when a supervisor shuts down mid-startup. */
    signal?: AbortSignal;
}

function parseArguments(): WorkerOptions {
    const args = process.argv.slice(2);
    const options: WorkerOptions = {
        reset: false,
        help: false
    };

    for (const arg of args) {
        switch (arg) {
            case '--reset':
                options.reset = true;
                break;
            case '--help':
            case '-h':
                options.help = true;
                break;
            default:
                if (arg.startsWith('--')) {
                    logger.warn({ argument: arg }, 'Unknown command line argument');
                }
        }
    }

    return options;
}

function showHelp(): void {
    console.log(`
GitHub Issue Worker

Usage: node src/worker.js [options]

Options:
  --reset    Clear all queue data before starting worker
  --help     Show this help message

Examples:
  node src/worker.js                 # Start worker normally
  node src/worker.js --reset         # Reset queues and start worker
`);
}

export interface StartedWorker {
    worker: MainWorker;
    runtimeBuildWorker: Worker<AgentRuntimeBuildJobData>;
    /** Closes both BullMQ workers and the worker's Redis connections. */
    close(): Promise<void>;
}

function initializeSpritesRuntime(): void {
    if (!process.env.PROPR_SPRITES_TOKEN && !process.env.SPRITES_TOKEN) return;
    const runtime = getAgentRuntime({ runtime: 'sprites' });
    if (runtime instanceof SpritesRuntime) void runtime.initialize();
}

async function startWorker(options: WorkerOptions = {}): Promise<StartedWorker> {
    // Opt-in (Fly legacy Docker): the API is already serving; only the worker
    // waits for a Docker daemon that is still booting.
    await waitForDockerApiAtStartup({ logger, signal: options.signal });
    await prepareWorktreeHost();
    const workerId = `worker:${generateCorrelationId()}`;
    let workerConcurrency = resolveWorkerConcurrency();
    let aiPrimaryTag = 'AI';

    validateAttachmentBaseUrlConfig();

    // No jobs may be claimed against a partially migrated schema.
    // Then copy extension profiles into the extension library once (never blocks startup).
    await runMigrations().then(async () => (await import('./extensionLibraryStartup.js')).migrateExtensionLibrary());
    // A malformed or mismatched per-agent admission policy must not leave an agent uncapped.
    await (await import('@propr/core')).validateAgentRunAdmissionPolicy();
    initializeSpritesRuntime();

    await bootstrapEnvironmentSettings();
    await loadSettingsFromConfig();
    await detectBotUsername();

    try {
        const settings = await loadSettings();
        workerConcurrency = resolveWorkerConcurrency(settings?.worker_concurrency);
    } catch (error) {
        const err = error as Error;
        logger.warn({ error: err.message }, 'Failed to load settings from config, using environment fallbacks for worker runtime settings');
    }

    try {
        aiPrimaryTag = await loadAiPrimaryTag();
    } catch (error) {
        const err = error as Error;
        logger.warn({ error: err.message }, 'Failed to load AI primary tag, using default');
    }

    logger.info({
        queue: GITHUB_ISSUE_QUEUE_NAME,
        processingTag: AI_PROCESSING_TAG,
        primaryTag: aiPrimaryTag,
        doneTag: AI_DONE_TAG,
        concurrency: workerConcurrency,
        resetPerformed: options.reset || false
    }, 'Starting GitHub Issue Worker...');

    const agentImagePreparationQueue: Queue<AgentImagePreparationJobData> = createAgentImagePreparationQueue();
    await agentImagePreparationQueue.setGlobalConcurrency(1);
    const agentImagePreparationWorker = new Worker<AgentImagePreparationJobData>(
        AGENT_IMAGE_PREPARATION_QUEUE_NAME,
        async (job) => {
            await processAgentImagePreparationJob(job);
            logger.info({ requestedImageTag: job.data.imageTag }, 'Worker-owned unified agent image preparation completed');
        },
        {
            connection: {
                host: process.env.REDIS_HOST || 'localhost',
                port: parseInt(process.env.REDIS_PORT || '6379', 10),
                maxRetriesPerRequest: null,
            },
            concurrency: 1,
        },
    );
    agentImagePreparationWorker.on('failed', (job, error) => {
        logger.error({ imageTag: job?.data.imageTag, error: error.message }, 'Worker-owned unified agent image preparation failed');
    });

    // Runtime-package preparation must stay available while startup waits for
    // readiness: rebuilding a missing runtime image (and the registry refresh
    // after it succeeds) can be exactly what establishes readiness.
    const runtimeBuildWorker = new Worker<AgentRuntimeBuildJobData>(
        AGENT_RUNTIME_BUILD_QUEUE_NAME,
        async (job) => {
            logger.info({ buildId: job.data.buildId, packages: job.data.packages }, 'Building agent runtime package profile');
            await job.updateProgress(5);
            const state = await buildAgentRuntimePackageProfile(job.data);
            if (state.buildId !== job.data.buildId) {
                logger.info({ buildId: job.data.buildId, currentBuildId: state.buildId }, 'Agent runtime build was superseded');
                return state;
            }
            await job.updateProgress(90);
            await AgentRegistry.getInstance().refresh();
            await job.updateProgress(100);
            logger.info({ buildId: job.data.buildId, imageCount: Object.keys(state.images).length }, 'Agent runtime package profile activated');
            return state;
        },
        {
            connection: {
                host: process.env.REDIS_HOST || 'localhost',
                port: parseInt(process.env.REDIS_PORT || '6379', 10),
                maxRetriesPerRequest: null
            },
            concurrency: 1
        }
    );
    runtimeBuildWorker.on('failed', (job, error) => {
        logger.error({ buildId: job?.data.buildId, error: error.message }, 'Agent runtime package build failed');
    });

    const heartbeatRedis = new Redis({
        host: process.env.REDIS_HOST || 'localhost',
        port: parseInt(process.env.REDIS_PORT || '6379', 10),
        retryStrategy: (times: number) => Math.min(times * 50, 2000)
    });

    let mainWorkerStarted = false;
    let intakeReadiness: AgentIntakeReadiness = 'worker_unavailable';
    let intakeReadinessExpiresAt = 0;
    let readinessCheck: Promise<void> | undefined;
    let closing = false;
    const publishIntakeReadiness = (): void => {
        if (closing || readinessCheck) return;
        readinessCheck = checkWorkerIntakeReadiness(AgentRegistry.getInstance())
            .catch(error => {
                logger.warn({ error: (error as Error).message }, 'Could not check worker agent readiness');
                return 'worker_unavailable' as const;
            })
            .then(async readiness => {
                if (!closing) {
                    intakeReadiness = readiness === 'ready' && !mainWorkerStarted ? 'worker_unavailable' : readiness;
                    await publishAgentIntakeReadiness(heartbeatRedis, workerId, intakeReadiness);
                    intakeReadinessExpiresAt = Date.now() + 90_000;
                }
            })
            .catch(error => logger.warn({ error: (error as Error).message }, 'Could not publish worker agent readiness'))
            .finally(() => { readinessCheck = undefined; });
    };
    publishIntakeReadiness();
    const intakeReadinessInterval = setInterval(publishIntakeReadiness, 30000);

    // Do not advertise or claim task capacity while an image is still building.
    let preparedRegistry: Awaited<ReturnType<typeof prepareAgentRegistryAtStartup>>;
    try {
        preparedRegistry = await prepareAgentRegistryAtStartup({ signal: options.signal });
    } catch (error) {
        // Aborted by shutdown: nothing else has started yet, so close what has.
        closing = true;
        clearInterval(intakeReadinessInterval);
        await Promise.allSettled([runtimeBuildWorker.close(), agentImagePreparationWorker.close(), agentImagePreparationQueue.close(),
            publishAgentIntakeReadiness(heartbeatRedis, workerId, null).finally(() => heartbeatRedis.quit())]);
        throw error;
    }
    const agentImageWatchdog = startAgentImageWatchdog(preparedRegistry);

    // Capacity travels with the heartbeat, in a hash keyed by the same worker
    // ids. The dashboard can only say "all agents are busy" when it can compare
    // the active job count against real capacity, and nothing else knows how
    // many jobs this process was started to run at once.
    const sendHeartbeat = async (): Promise<void> => {
        try {
            await heartbeatRedis.sadd('system:status:workers', workerId);
            await heartbeatRedis.expire('system:status:workers', 90);
            await heartbeatRedis.hset('system:status:worker-capacity', workerId, String(workerConcurrency));
            await heartbeatRedis.expire('system:status:worker-capacity', 90);
            logger.debug('Worker heartbeat sent');
        } catch (error) {
            const err = error as Error;
            logger.error({ error: err.message }, 'Failed to send worker heartbeat');
        }
    };

    await sendHeartbeat();
    const heartbeatInterval = setInterval(sendHeartbeat, 30000);

    setUltrafixDeps(createUltrafixDeps());
    logger.info('Ultrafix dependencies initialized for worker');

    // Wire up check_run dependencies for ultrafix readiness gating
    setCheckRunDeps({
        areAllChecksPassing,
        getCurrentPRHead,
        getCheckRunsStatus: getCheckRunsStatusForRepo,
    });
    logger.info('Check run dependencies initialized for ultrafix');

    // --- Real-time Config Subscription Setup ---
    // Create a dedicated Redis client for subscription (subscriber clients cannot run other commands)
    const subscriberRedis = new Redis({
        host: process.env.REDIS_HOST || 'localhost',
        port: parseInt(process.env.REDIS_PORT || '6379', 10),
        retryStrategy: (times: number) => Math.min(times * 50, 2000)
    });

    // Subscribe to config update events
    subscriberRedis.subscribe(CONFIG_EVENT_CHANNEL, (err) => {
        if (err) {
            logger.error({ error: err.message }, 'Failed to subscribe to config events channel');
        } else {
            logger.info({ channel: CONFIG_EVENT_CHANNEL }, 'Subscribed to config update events');
        }
    });

    // Opt-in idle shutdown: register with the daemon and follow its drain request (exit 0).
    const idleShutdownListener = startIdleShutdownListener({
        role: 'worker',
        createConnection: () => subscriberRedis.duplicate() as never,
        log: logger,
    });

    // Handle incoming config update messages
    subscriberRedis.on('message', async (channel, message) => {
        if (channel === CONFIG_EVENT_CHANNEL) {
            try {
                const event = JSON.parse(message);
                logger.info({ event }, 'Received config update event');

                // Handle agent config updates by refreshing the registry
                if (event.subtype === 'agents_update' || event.subtype === 'synthetic_agents_update') {
                    await refreshAgentRegistryForConfigUpdate(event.subtype);
                    publishIntakeReadiness();
                }

                if (event.subtype === 'settings_update' || event.subtype === 'followup_keywords_update') {
                    logger.info('Reloading worker runtime settings due to settings_update event...');
                    try {
                        await loadSettingsFromConfig();
                        logger.info('Worker runtime settings reloaded successfully');
                    } catch (settingsError) {
                        const err = settingsError as Error;
                        logger.error({ error: err.message }, 'Failed to reload worker runtime settings');
                    }
                }
            } catch (parseError) {
                const err = parseError as Error;
                logger.error({ error: err.message, message }, 'Failed to parse config update event');
            }
        }
    });

    let taskStateFinalizers: PRCommentTaskStateFinalizers | undefined;
    const stateManager = getStateManager();
    const worker = await createConfiguredMainWorker({
        queueName: GITHUB_ISSUE_QUEUE_NAME,
        concurrency: workerConcurrency,
        workerFactory: createWorker,
        processors: {
            processGitHubIssueJob,
            processPullRequestCommentJob,
            processTaskImportJob,
            processSystemTaskJob,
            processMergeConflictJob,
            processGoalJob, processAgentRunJob, processAgentActionJob,
        },
        beforeProcess: async job => {
            if ((intakeReadiness !== 'ready' || Date.now() >= intakeReadinessExpiresAt)
                && ['processGitHubIssue', 'processPullRequestComment', 'processMergeConflict'].includes(job.name)) {
                await job.moveToDelayed(Date.now() + 30_000, job.token);
                throw new DelayedError();
            }
            const reason = await preventWithdrawnJob(job);
            return reason ? { status: 'cancelled', reason } : null;
        },
        beforeRun: configuredWorker => {
            taskStateFinalizers = attachPRCommentTaskStateFinalizers(configuredWorker, stateManager, ultrafixFailedStepFinalizerOptions);
        },
    });
    mainWorkerStarted = true;
    publishIntakeReadiness();
    if (!taskStateFinalizers) throw new Error('PR comment task state finalizers were not attached');
    const attachedTaskStateFinalizers = taskStateFinalizers;
    const taskStateRecovery = await startWorkerTaskStateRecovery({
        stateManager, replacement: getTaskReplacementService(),
        recoverGoals: () => recoverNonterminalGoals(),
        reconcileCiSuspensions: async () => ({
            ...await reconcileFollowupCiSuspensions(),
            closedPullRequests: await cancelClosedPullRequestValidation(),
            epicQueues: await reconcileEpicExecutionQueues(),
        }),
        recoverFollowupHandoffs: () => recoverFollowupHandoffsAndClosedHolds(),
    });

    const usageTipsRunner = await startUsageTipsSelectionRunner();
    const egressProxySweeper = startEgressProxySweeper();
    enforceInstanceNetworkPolicyOutsideRuns();

    const close = async (): Promise<void> => {
        closing = true;
        clearInterval(heartbeatInterval);
        clearInterval(intakeReadinessInterval);
        const stopAdvertisingReadiness = publishAgentIntakeReadiness(heartbeatRedis, workerId, null)
            .catch(error => logger.warn({ error }, 'Could not clear worker agent readiness'));
        // Before draining jobs: an image build would otherwise run on (or keep
        // waiting for the slot) until the stop timeout kills the process and
        // leaves the slot held by a dead owner.
        agentImageWatchdog.close(); await abortAgentImageBuildsForShutdown();
        await usageTipsRunner.close();
        await taskStateRecovery.close();
        // Proxies close only after running jobs (and their containers) have drained.
        await worker.close().finally(() => egressProxySweeper.close());
        await closeAgentRuntimes();
        await attachedTaskStateFinalizers.close();
        await closeStateManager();
        await runtimeBuildWorker.close();
        await agentImagePreparationWorker.close();
        await agentImagePreparationQueue.close();
        await closeAgentImageBuildLock();
        await heartbeatRedis.srem('system:status:workers', workerId);
        await heartbeatRedis.hdel('system:status:worker-capacity', workerId);
        // Deregistering tells an idle-shutdown daemon this worker has stopped.
        await idleShutdownListener.stop();
        await subscriberRedis.quit();
        await stopAdvertisingReadiness;
        await heartbeatRedis.quit();
    };
    if (options.installSignalHandlers !== false) {
        for (const signal of ['SIGINT', 'SIGTERM'] as const) {
            process.on(signal, async () => {
                logger.info(`Worker received ${signal}, shutting down gracefully...`);
                await close();
                process.exit(0);
            });
        }
    }

    return { worker, runtimeBuildWorker, close };
}

export type { WorkerOptions };
export { processGitHubIssueJob, processPullRequestCommentJob, processTaskImportJob, processSystemTaskJob, processMergeConflictJob, processGoalJob, startWorker };

if (import.meta.url === `file://${process.argv[1]}`) {
    const options = parseArguments();

    if (options.help) {
        showHelp();
        process.exit(0);
    }

    async function main(): Promise<void> {
        try {
            if (options.reset) {
                logger.info('Reset flag detected, clearing worker queue data...');
                await resetWorkerQueues();
                logger.info('Worker reset completed successfully');
            }

            await startWorker(options).then(() => import('./jobs/pullRequestStatusSignal.js')).then(signal => signal.enablePullRequestStatusMaintenance({ backfill: true }));
        } catch (error) {
            const err = error as Error;
            logger.error({ error: err.message }, 'Failed to start worker');
            process.exit(1);
        }
    }

    main();
}

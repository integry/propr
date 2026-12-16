import 'dotenv/config';
import { enablePullRequestStatusMaintenance } from './jobs/pullRequestStatusSignal.js';
import { scheduleManagedDiagnostics } from './daemon/managedDiagnostics.js';
import { reconcileTaskIntentsSafely } from './daemon/taskIntentReconciliation.js';
import { Redis } from 'ioredis';
import type { Logger } from 'pino';
import { parseTruthyEnvValue, resolveGithubEventIntakeMode } from '@propr/shared';
import {
    getAuthenticatedOctokit,
    generateCorrelationId,
    getGitHubPollingRetryAt,
    withGitHubCaller,
    handleError,
    withRetry,
    retryConfigs,
    shutdownQueue,
    getDefaultModel,
    initializeWebhookHandler,
    validateGithubIntakePrerequisites,
    RoutingWebSocketIntakeService,
    handleCommentDeleted,
    handleCommentEdited,
    processCommentEvent,
    setUltrafixDeps,
    setUltrafixCheckRunHook,
    areAllChecksPassing,
    getCurrentPRHead,
    getCheckRunsStatusForRepo,
    AgentRegistry,
    enableConfigReadCache,
    invalidateConfigReadCache,
    setGitHubRateBudgetStorage,
    WRITE_GITHUB_RATE_WINDOW,
    runMigrations, installIssueDispatchPublication,
    readAgentIntakeBlocker, readAgentIntakeSkipBlocker, agentIntakeSkipBlocker,
    logger,
    loadAllConfigs,
    reloadConfigs,
    getRepos,
    monitoredRepositoryFilter,
    getBotUsername, detectVerifiedBotUsername,
    getUserWhitelist,
    getFollowupKeywords,
    getPrimaryProcessingLabels,
    loadSettingsFromConfig,
    type AgentIntakeBlocker, type CommentPayload, type CommentEventConfig, type CommentEventType, type DeliveryDisposition,
} from '@propr/core';
import { pollForPullRequestComments } from './polling/prCommentPolling.js';
import { resetQueues, resetIssueLabels } from './daemon/queueReset.js';
import { sweepDraftContext } from './daemon/draftContextSweep.js';
import { sweepRepositoryEvents } from './daemon/repositoryEventRetention.js';
import { startPluginEventDispatch, sweepPluginDeliveries } from './daemon/pluginEventDispatch.js';
import { sweepPushRescues } from './daemon/rescueRefSweep.js';
import { scheduleWorktreeSweep } from './daemon/worktreeSweep.js';
import { scheduleAgentRunSweeps } from './agentRunScheduler.js';
import { scheduleUltrafixResumeSweep } from './daemon/ultrafixResumeSweep.js';
import { addEpicRetrySweeps } from './daemon/epicFinalizationRetrySweep.js';
import { scheduleNoChangeCompletionRecoverySweep } from './daemon/noChangeCompletionRecoverySweep.js';
import { scheduleIssueUpdateRedirectSweep } from './daemon/issueUpdateRedirectSweep.js';
import { scheduleAutoMergeSweep, sweepAutoMergeCandidates } from './daemon/autoMergeSweep.js';
import { scheduleMergeConflictSweep } from './daemon/mergeConflictSweep.js';
import { createDaemonWorkProducers } from './daemon/workProducers.js';
import { createUltrafixDeps } from './jobs/ultrafixBootstrap.js';
import { processDetectedIssue, fetchIssuesForRepo, type DetectedIssue } from './daemon/issueDetection.js';
import { setCheckRunDeps, resumeDeferredContinuation } from './jobs/ultrafixLoopContinuation.js';
import { parseArgs } from './daemon/cliArgs.js';
import { startRoutingStatusPublisher } from './daemon/routingStatusPublisher.js';
import { readSkippedIssuesByRepository, scanIssueRepository, scheduleSkippedIssueRecovery } from './daemon/skippedIssueRecovery.js';
import { startEventIntake } from './daemon/eventIntakeStartup.js';
import { createGitHubPollingScheduler } from './daemon/githubPollingScheduler.js';
import { resolveShutdownTimeoutMs } from './allInOneConfig.js';
import { recoverFromIdleWake, startDaemonIdleShutdown, type DaemonIdleShutdown } from './daemon/idleShutdown.js';

process.on('uncaughtException', (error: Error) => {
    logger.fatal({ error: error.message, stack: error.stack }, 'Uncaught exception in daemon');
    process.exit(1);
});

process.on('unhandledRejection', (reason: unknown) => {
    logger.fatal({ reason }, 'Unhandled rejection in daemon');
    process.exit(1);
});

const redisClient = new Redis({
    host: process.env.REDIS_HOST || '127.0.0.1',
    port: parseInt(process.env.REDIS_PORT || '6379', 10),
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
});

const POLLING_INTERVAL_MS = parseInt(process.env.POLLING_INTERVAL_MS || '60000', 10);
const MODEL_LABEL_PATTERN = process.env.MODEL_LABEL_PATTERN || '^llm-(.+)$';
const GITHUB_USER_BLACKLIST = (process.env.GITHUB_USER_BLACKLIST || '').split(',').filter(u => u);
const ENABLE_PR_COMMENT_POLLING = process.env.ENABLE_PR_COMMENT_POLLING === undefined
    ? true
    : parseTruthyEnvValue(process.env.ENABLE_PR_COMMENT_POLLING);

// Redis channel for real-time config update notifications
const CONFIG_EVENT_CHANNEL = 'system:config:events';

function getCommentConfig(blocker?: AgentIntakeBlocker): CommentEventConfig {
    return {
        redisClient,
        PR_FOLLOWUP_TRIGGER_KEYWORDS: getFollowupKeywords(),
        MODEL_LABEL_PATTERN,
        readIntakeBlocker: blocker ? async () => blocker : () => readAgentIntakeSkipBlocker(redisClient),
        processCommentEvent,
    };
}


async function pollForIssues(signal?: AbortSignal): Promise<DetectedIssue[]> {
    const correlationId = generateCorrelationId();
    const correlatedLogger: Logger = logger.withCorrelation(correlationId);

    if (signal?.aborted || getGitHubPollingRetryAt() > Date.now()) return [];
    correlatedLogger.info('Starting GitHub issue polling cycle...');

    let octokit;
    try {
        octokit = await withRetry(
            () => getAuthenticatedOctokit(),
            { ...retryConfigs.githubApi, correlationId },
            'get_authenticated_octokit'
        );
    } catch (authError) {
        handleError(authError, 'Failed to get authenticated Octokit instance', { correlationId });
        return [];
    }

    const allDetectedIssues: DetectedIssue[] = [];
    const repos = getRepos();
    const intakeBlocker = await readAgentIntakeBlocker(redisClient);
    // A worker that is still starting is no reason to skip: the work is queued.
    const readBlocker = async () => agentIntakeSkipBlocker(intakeBlocker ?? await readAgentIntakeBlocker(redisClient));
    const skipped = intakeBlocker ? undefined : await readSkippedIssuesByRepository(redisClient);
    await reconcileTaskIntentsSafely(redisClient, repos, Boolean(intakeBlocker));

    for (const repoFullName of repos) {
        if (signal?.aborted || getGitHubPollingRetryAt() > Date.now()) break;
        correlatedLogger.debug({ repository: repoFullName }, 'Polling repository');

        try {
            const issues = await scanIssueRepository(octokit, repoFullName, correlationId, {
                redis: redisClient, readBlocker, skipped: skipped?.get(repoFullName.toLowerCase()),
            });
            allDetectedIssues.push(...issues);

            if (ENABLE_PR_COMMENT_POLLING && !signal?.aborted && getGitHubPollingRetryAt() <= Date.now()) {
                await pollForPullRequestComments(octokit, repoFullName, correlationId, {
                    redisClient,
                    resolveReceiptAuthor: detectVerifiedBotUsername,
                    PR_FOLLOWUP_TRIGGER_KEYWORDS: getFollowupKeywords(),
                    MODEL_LABEL_PATTERN,
                    readIntakeBlocker: readBlocker,
                });
            }

        } catch (error) {
            handleError(error, `Error polling repository ${repoFullName}`, { correlationId });
        }
    }

    correlatedLogger.info({
        totalIssues: allDetectedIssues.length,
        repositories: repos.length
    }, 'Polling cycle completed');

    return allDetectedIssues;
}

// Reclaim stale draft context (generated_context + cached file previews) past its TTL.
// The first run on startup also backfills any historically-accumulated context, then
// it runs on an interval. Returns the interval handle so the caller can clear it on shutdown.
// The same hourly sweep prunes repository journal events past their 30-day retention
// and plugin delivery records past theirs.
async function scheduleDraftContextSweep(): Promise<NodeJS.Timeout> {
    const DRAFT_CONTEXT_SWEEP_INTERVAL_MS = parseInt(process.env.DRAFT_CONTEXT_SWEEP_INTERVAL_MS || `${60 * 60 * 1000}`, 10);
    const sweep = async () => { await sweepDraftContext(); await sweepRepositoryEvents(); await sweepPluginDeliveries(); };
    await sweep();
    return setInterval(() => { void sweep(); }, DRAFT_CONTEXT_SWEEP_INTERVAL_MS);
}

// Delete push-salvage rescue refs and bundles past PUSH_RESCUE_RETENTION_DAYS. Runs in the
// background so a slow remote never delays startup.
function schedulePushRescueSweep(): NodeJS.Timeout {
    const PUSH_RESCUE_SWEEP_INTERVAL_MS = parseInt(process.env.PUSH_RESCUE_SWEEP_INTERVAL_MS || `${6 * 60 * 60 * 1000}`, 10);
    void sweepPushRescues();
    return setInterval(() => { void sweepPushRescues(); }, PUSH_RESCUE_SWEEP_INTERVAL_MS);
}

export interface StartedDaemon {
    /** Stops intake, sweeps and the daemon's Redis clients. Never exits the process. */
    close(): Promise<void>;
}

export interface DaemonStartOptions {
    reset?: boolean;
    /** Install the standalone SIGINT/SIGTERM handlers that close and exit (default true). */
    installSignalHandlers?: boolean;
    /**
     * Close the process-wide task queue connection on close (default true). A
     * composed process (all-in-one) keeps it open until its worker has drained.
     */
    closeSharedQueue?: boolean;
    /**
     * Composed process (all-in-one): an idle shutdown ends in this coordinated close of every component, exiting with
     * at least `exitCode`, and with at least 1 when it is still running at `exitBy` (the wake arranged for scheduled work).
     * Given, idle shutdown can stop the instance; a standalone daemon reports that it needs the composed process.
     */
    idleShutdownStop?: (exitCode?: number, options?: { exitBy?: number | null; activitySince?: number | null }) => void;
}

async function startDaemon(options: DaemonStartOptions = {}): Promise<StartedDaemon> {
    // No config, queue, or event intake may start against a partially migrated schema.
    await runMigrations();

    await loadAllConfigs();

    // Wire up ultrafix dependencies so packages/core can call into app-level services
    // without cross-package imports. This also installs the Ultrafix journal writer.
    setUltrafixDeps(createUltrafixDeps());

    // Wire up check_run dependencies for ultrafix readiness gating
    setCheckRunDeps({
        areAllChecksPassing,
        getCurrentPRHead,
        getCheckRunsStatus: getCheckRunsStatusForRepo,
    });

    // Wire up check_run hook to resume deferred ultrafix continuations
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    setUltrafixCheckRunHook(async (owner: string, repo: string, prNumber: number, _headSha: string) => {
        const log = logger.withCorrelation(generateCorrelationId());
        await resumeDeferredContinuation({ owner, repo, pr: prNumber }, redisClient, log as unknown as Logger);
    });
    // The sweeps that queue work, create runs or act on GitHub: an idle drain pauses them before its last check.
    const producers = createDaemonWorkProducers(logger, ['issue dispatch publication', installIssueDispatchPublication]);
    // Retry obligations and deferred reviews are swept here too, so a daemon
    // without the API server and with polling off does not wait for a webhook.
    const canAdmitWork = async () => !await readAgentIntakeBlocker(redisClient);
    producers.add('Ultrafix resume sweep', () => scheduleUltrafixResumeSweep(redisClient, { canResume: canAdmitWork }));
    addEpicRetrySweeps(producers);
    producers.add('no-change completion recovery sweep', () => scheduleNoChangeCompletionRecoverySweep(redisClient));
    producers.add('issue update redirect sweep', () => scheduleIssueUpdateRedirectSweep(redisClient));
    producers.add('auto-merge sweep', () => scheduleAutoMergeSweep(undefined, async () => { if (await canAdmitWork()) await sweepAutoMergeCandidates(); }));

    const repos = getRepos();
    await reconcileTaskIntentsSafely(redisClient, repos, Boolean(await readAgentIntakeBlocker(redisClient)));

    if (repos.length === 0) {
        logger.warn('No repositories configured yet. The daemon will stay active and reload repositories added through setup or Settings.');
    }

    if (options.reset) {
        logger.info('Reset flag detected, clearing all queue data and issue labels...');

        try {
            await resetQueues();
            await resetIssueLabels();
            logger.info('Reset completed successfully');
        } catch (error) {
            logger.error({ error: (error as Error).message }, 'Reset failed');
            process.exit(1);
        }
    }

    const heartbeatRedis = new Redis({
        host: process.env.REDIS_HOST || 'localhost',
        port: parseInt(process.env.REDIS_PORT || '6379', 10),
        retryStrategy: (times: number) => Math.min(times * 50, 2000)
    });
    enableConfigReadCache();
    setGitHubRateBudgetStorage(
        key => heartbeatRedis.get(key),
        (key, value) => heartbeatRedis.eval(WRITE_GITHUB_RATE_WINDOW, 1, key, value),
    );

    const sendHeartbeat = async (): Promise<void> => {
        try {
            await heartbeatRedis.set('system:status:daemon', Date.now(), 'EX', 90);
            logger.debug('Daemon heartbeat sent');
        } catch (error) {
            logger.error({ error: (error as Error).message }, 'Failed to send daemon heartbeat');
        }
    };

    await sendHeartbeat();
    const heartbeatInterval = setInterval(sendHeartbeat, 30000);

    const draftContextSweepInterval = await scheduleDraftContextSweep();
    // Plugin event subscriptions read the journal the retention sweep above prunes.
    producers.add('plugin event dispatch', startPluginEventDispatch);
    const pushRescueSweepInterval = schedulePushRescueSweep();
    const worktreeSweepInterval = scheduleWorktreeSweep();
    // Fires scheduled agents, retries runs the cost gate deferred, fails runs
    // whose worker stopped, and revokes leftover run-scoped MCP grants.
    producers.add('agent run sweeps', () => scheduleAgentRunSweeps());
    const stopManagedDiagnostics = scheduleManagedDiagnostics();

    let routingService: RoutingWebSocketIntakeService | null = null;

    const primaryProcessingLabels = getPrimaryProcessingLabels();
    const GITHUB_BOT_USERNAME = getBotUsername();
    const GITHUB_USER_WHITELIST = getUserWhitelist();

    const polling = createGitHubPollingScheduler({
        intervalMs: POLLING_INTERVAL_MS,
        rateLimitRetryAt: getGitHubPollingRetryAt,
        poll: async signal => {
            try {
                await withGitHubCaller('daemon_poll', () => pollForIssues(signal));
            } finally {
                const retryAt = getGitHubPollingRetryAt();
                if (retryAt > Date.now()) {
                    logger.info({ retryAt: new Date(retryAt).toISOString() }, 'GitHub polling deferred by rate limit');
                }
            }
        },
        onError: error => { handleError(error, 'daemon polling'); },
    });

    // Resolve how GitHub events are delivered. The new default is `routing_websocket`,
    // with explicit `polling` and `direct_webhook` opt-ins. The legacy boolean
    // ENABLE_GITHUB_WEBHOOKS is deprecated and no longer selects the mode — the
    // resolver surfaces a deprecation warning when it is still set (logged below).
    //
    // Resolved inside startDaemon (not at module load) so an invalid
    // GITHUB_EVENT_INTAKE_MODE throws here and is reported through the daemon's
    // structured logger via startDaemon(...).catch(...), instead of crashing during
    // module initialization before any logging is wired up.
    const eventIntakeModeResult = resolveGithubEventIntakeMode({
        eventIntakeMode: process.env.GITHUB_EVENT_INTAKE_MODE,
        enableGithubWebhooks: process.env.ENABLE_GITHUB_WEBHOOKS,
    });
    const EVENT_INTAKE_MODE = eventIntakeModeResult.mode;
    // Leave time in the process shutdown budget for the remaining services.
    // The polling AbortSignal can stop further scans, but cannot bound an
    // already-issued GitHub or Redis request.
    const pollDrainTimeout = EVENT_INTAKE_MODE === 'polling'
        ? Math.floor(resolveShutdownTimeoutMs(process.env.PROPR_SHUTDOWN_TIMEOUT_MS) / 2)
        : 0;

    // Surface resolver warnings on startup (e.g. a still-present, deprecated
    // ENABLE_GITHUB_WEBHOOKS that no longer affects mode selection).
    for (const warning of eventIntakeModeResult.warnings) {
        logger.warn({ eventIntakeMode: EVENT_INTAKE_MODE }, warning);
    }

    // The daemon owns the GitHub intake surface, so it is the process that
    // validates mode-specific prerequisites at boot (relay credentials for
    // routing_websocket, a webhook secret for direct_webhook, usable auth for
    // polling). Doing it here — rather than as a side effect of importing GitHub
    // auth — keeps workers and other core consumers from failing startup over
    // intake settings they do not own.
    //
    // Pass the already-resolved mode so the prerequisites check does not resolve a
    // second time and re-log the same resolver deprecation warnings already emitted
    // above (e.g. for a still-present ENABLE_GITHUB_WEBHOOKS).
    validateGithubIntakePrerequisites(EVENT_INTAKE_MODE);

    const baseStartupLog = {
        repositories: repos,
        primaryProcessingLabels,
        modelLabelPattern: MODEL_LABEL_PATTERN,
        defaultModelName: getDefaultModel(),
        botUsername: GITHUB_BOT_USERNAME || 'not configured',
        userWhitelist: GITHUB_USER_WHITELIST.length > 0 ? GITHUB_USER_WHITELIST : '',
        userBlacklist: GITHUB_USER_BLACKLIST.length > 0 ? GITHUB_USER_BLACKLIST : 'no users blocked',
        prFollowupTriggerKeywords: getFollowupKeywords(),
        resetPerformed: !!options.reset
    };

    // Initialize the shared webhook handler — registers the processors that turn
    // GitHub events into ProPR work. Used by both routing_websocket (events arrive
    // over the routing relay) and direct_webhook (events arrive at the local
    // webhook endpoint); only the event source differs.
    const initSharedWebhookHandler = async (): Promise<void> => {
        await initializeWebhookHandler({
            issueProcessor: (issue: DetectedIssue, correlationId: string) => processDetectedIssue(issue, correlationId, redisClient),
            commentProcessor: processCommentEventWrapper,
            readIntakeBlocker: () => readAgentIntakeSkipBlocker(redisClient),
            commentDeletedHandler: handleCommentDeletedWrapper,
            commentEditedHandler: handleCommentEditedWrapper,
            redisClient,
            repositoryFilter: monitoredRepositoryFilter,
        });
        // Webhook transitions (PR state, check runs) keep PR status blocks current.
        await enablePullRequestStatusMaintenance();
    };

    // Serialize every reload source so an earlier, slower persisted-config read
    // cannot overwrite a newer notification's state after it completes.
    let configReloadQueue = Promise.resolve();
    const enqueueConfigReload = (): Promise<void> => {
        configReloadQueue = configReloadQueue
            .then(() => {
                invalidateConfigReadCache();
                return reloadConfigs();
            })
            // The relay's delivery interest mirrors the monitored repositories;
            // an unchanged declaration is not re-sent.
            .then(() => routingService?.refreshDeliveryInterest())
            .catch((error: unknown) => {
                logger.error({ error: (error as Error).message }, 'Failed to reload daemon config');
            });
        return configReloadQueue;
    };

    const configReloadInterval = setInterval(() => { void enqueueConfigReload(); }, 5 * 60 * 1000);

    // --- Real-time Config Subscription Setup ---
    // Create a dedicated Redis client for subscription (subscriber clients cannot run other commands)
    const subscriberRedis = new Redis({
        host: process.env.REDIS_HOST || '127.0.0.1',
        port: parseInt(process.env.REDIS_PORT || '6379', 10),
        retryStrategy: (times: number) => Math.min(times * 50, 2000)
    });

    // Handle incoming config update messages
    subscriberRedis.on('message', async (channel, message) => {
        if (channel === CONFIG_EVENT_CHANNEL) {
            try {
                const event = JSON.parse(message);
                logger.info({ event }, 'Received config update event, reloading configs...');

                // 1. Reload base configs (repos, settings, tags, etc.)
                await enqueueConfigReload();

                // 2. Handle specific update types
                if (event.subtype === 'agents_update' || event.subtype === 'synthetic_agents_update') {
                    logger.info('Refreshing AgentRegistry...');
                    try {
                        await AgentRegistry.getInstance().refresh();
                    } catch (agentError) {
                        const err = agentError as Error;
                        logger.error({ error: err.message }, 'Failed to refresh AgentRegistry');
                    }
                }

                // Coalesce updates while a pass is running; the next pass reads the latest config.
                if (event.subtype === 'repos_update' && EVENT_INTAKE_MODE === 'polling') {
                    polling.requestPoll();
                }
            } catch (error) {
                const err = error as Error;
                logger.error({ error: err.message }, 'Error handling config update event');
            }
        }
    });

    // Start only the components for the resolved intake mode. Configuration is
    // subscribed and caught up inside this startup boundary before polling or
    // routed/webhook dispatch can begin.
    const intakeStartup = await startEventIntake(EVENT_INTAKE_MODE, {
        prepareConfiguration: async () => {
            // Subscribe before the catch-up reload so a repository saved between
            // the initial startup read and subscription cannot be missed. Any
            // later update either appears in the read or arrives as a message.
            await subscriberRedis.subscribe(CONFIG_EVENT_CHANNEL);
            logger.info({ channel: CONFIG_EVENT_CHANNEL }, 'Subscribed to config update events');
            await enqueueConfigReload();
        },
        startPolling: polling.start,
        pollingIntervalMs: POLLING_INTERVAL_MS,
        initWebhookHandler: initSharedWebhookHandler,
        // Assigned on creation, not after startup resolves, so a config reload
        // while the status publisher starts still refreshes the delivery interest.
        createRoutingService: () => (routingService = new RoutingWebSocketIntakeService()),
        startRoutingStatusPublisher: (service) => startRoutingStatusPublisher(service, heartbeatRedis),
        logger,
        startupLogContext: baseStartupLog,
        webhookSecretConfigured: !!process.env.GH_WEBHOOK_SECRET,
        routingUrl: process.env.PROPR_ROUTING_URL,
    });
    if (EVENT_INTAKE_MODE !== 'polling') {
        producers.add('skipped issue recovery', () => scheduleSkippedIssueRecovery({ redis: redisClient, intervalMs: POLLING_INTERVAL_MS }));
    }
    producers.add('merge conflict sweep', () => scheduleMergeConflictSweep(EVENT_INTAKE_MODE, redisClient));

    // In all-in-one the API is listening before the daemon starts. Finish direct
    // recovery before arming idle shutdown so a long batch cannot itself be drained.
    const recovery = recoverFromIdleWake({ redis: redisClient, routingService, intakeMode: EVENT_INTAKE_MODE, processStartedAt: performance.timeOrigin })
        .catch((error: unknown) => logger.warn({ error: (error as Error).message }, 'Idle wake recovery failed'));
    let closing = false;
    let idleShutdown: DaemonIdleShutdown | null = null;
    const close = async (): Promise<void> => {
        closing = true;
        const pollingStopped = polling.stop(pollDrainTimeout);
        await idleShutdown?.stop();
        const intervals = [configReloadInterval, heartbeatInterval, draftContextSweepInterval, pushRescueSweepInterval, worktreeSweepInterval];
        for (const interval of intervals) if (interval) clearInterval(interval);
        stopManagedDiagnostics();
        await producers.stop();
        // Stop the routing service first so it can drain in-flight deliveries and
        // send their ACKs while the connection is still up, THEN stop the publisher
        // (which clears the published routing state). Clearing first would report the
        // routing path as down in Redis while it is still actively draining.
        if (!await pollingStopped) {
            logger.warn({ timeoutMs: pollDrainTimeout }, 'GitHub polling did not drain before shutdown; continuing');
        }
        if (routingService) await routingService.stop();
        await intakeStartup.routingStatusPublisher?.stop();
        await subscriberRedis.quit();
        await heartbeatRedis.quit();
        await redisClient.quit();
        if (options.closeSharedQueue !== false) await shutdownQueue();
    };
    // Composed (all-in-one), an idle stop closes every component together. Standalone, idle shutdown only reports
    // its status: separate processes could not all be started again if a stop were called off, so it never stops.
    if (options.installSignalHandlers !== false || options.idleShutdownStop) {
        const startIdleController = () => {
            if (closing) return;
            idleShutdown = startDaemonIdleShutdown({ redis: redisClient, intakeMode: EVENT_INTAKE_MODE,
                getRoutingService: () => routingService, producers, close, stopProcess: options.idleShutdownStop });
        };
        if (EVENT_INTAKE_MODE === 'direct_webhook') void recovery.then(startIdleController);
        else startIdleController();
    }
    if (options.installSignalHandlers !== false) {
        const shutdown = async (signal: string): Promise<void> => {
            logger.info(`Received ${signal}, shutting down gracefully...`);
            await close();
            process.exit(0);
        };
        process.on('SIGINT', () => { void shutdown('SIGINT'); });
        process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
    }
    return { close };
}

const processCommentEventWrapper = (
    payload: CommentPayload, eventType: CommentEventType, correlationId: string, blocker?: AgentIntakeBlocker,
): Promise<void | DeliveryDisposition> => processCommentEvent(payload, eventType, correlationId, getCommentConfig(blocker));
const handleCommentDeletedWrapper = (payload: CommentPayload, eventType: CommentEventType, correlationId: string): Promise<void> =>
    handleCommentDeleted(payload, eventType, correlationId, getCommentConfig());
const handleCommentEditedWrapper = (payload: CommentPayload, eventType: CommentEventType, correlationId: string, blocker?: AgentIntakeBlocker): Promise<void> =>
    handleCommentEdited(payload, eventType, correlationId, getCommentConfig(blocker));

export {
    fetchIssuesForRepo,
    pollForIssues,
    startDaemon,
    resetQueues,
    resetIssueLabels,
    processDetectedIssue,
    loadSettingsFromConfig,
    processCommentEventWrapper as processCommentEvent,
    handleCommentDeletedWrapper as handleCommentDeleted,
    handleCommentEditedWrapper as handleCommentEdited
};

if (import.meta.url === `file://${process.argv[1]}`) {
    const options = parseArgs();
    startDaemon(options).catch(error => {
        const err = error as Error;
        logger.error({ error: err.message }, 'Daemon startup failed');
        process.exit(1);
    });
}

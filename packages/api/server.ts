import { createRepositoryImageControllerHandler } from './routes/repositoryImageControllerRoutes.js';
import { registerFlyOriginProof } from './flyConnectOrigin.js';
import { checkApiQueueLayouts } from '@propr/core';
import { once } from 'node:events';
import { createScopedTokenPreflightRoute } from './routes/scopedTokenPreflightRoutes.js';
import { checkScopedAgentToken } from './services/scopedTokenPreflight.js';
import { createExtensionLibraryRoutes } from './routes/extensionProfileRoutes.js';
import { startConfiguredFleetData, refusePublicFleetData } from './fleetDataListener.js';
import { createStorageRouteEntries } from './instanceStorageRouteRegistry.js';
import { createPluginRouteEntries } from './pluginRouteRegistry.js';
import { createPluginRoutes } from './routes/pluginRoutes.js';
import { createPluginActivityRoutes } from './routes/pluginActivityRoutes.js';
import { createPluginWebhookAdminRoutes, createPluginWebhookHandlers } from './routes/pluginWebhookRoutes.js';
import { PluginWebhookRunner } from '../core/src/plugins/pluginWebhookRunner.js';
import { PluginWebhookReceiver } from '../core/src/plugins/pluginWebhookReceiver.js';
import { protectStorageQueue } from '../core/src/storage/lifecycle.js';
import { createDefaultStorageService, createInstanceStorageRoutes } from './routes/instanceStorageRoutes.js';
import { startDashboardReadService, type DashboardReadService } from './services/dashboardReadService.js';
import { readDashboardAgentIntake } from './services/dashboardAgentIntake.js';
import { createUsageTipsRoutes } from './routes/usageTipsRoutes.js';
import { createAgentExecutionCapabilityRoutes } from './routes/agentExecutionCapabilityRoutes.js';
import { dashboardNarrativeModel } from './routes/dashboardNarrativeModel.js';
import { isDashboardSummaryEnabled } from './routes/dashboardSummarySetting.js';
import { officialCachePrice } from './routes/analyticsPricing.js';
import { createTaskSubmissionRoutes, taskSubmissionUpload } from './routes/taskSubmissionRoutes.js';
import { GOAL_TASK_GUARD_MOUNTS } from './openapi/directRoutes.js';
import { createRepositoryMediaRoutes } from './routes/repositoryMediaRoutes.js';
import { createPreviewMediaRoutes } from './routes/previewMediaRoutes.js';
import { createMcpSetupHandler } from './routes/mcpSetupRoutes.js';
import { proprBuildInfo, ROUTING_STATUS_REDIS_KEY } from '@propr/shared';
/* eslint-disable max-lines -- route registration and coordinated shutdown share startup state */
import express, { Request, Response } from 'express';
import { mountMcp, mcpResponseHeaders, isMcpEndpointPath } from './mcp/server.js';
import { installPlanStartRunner } from './services/planStartRunner.js';
import { getMcpOriginSync, isMcpEnabledSync, invalidateMcpConfigCache, resolveMcpConfig } from './mcp/configResolver.js';
import { startConnectMcpRegistration, type ConnectRegistrationManager } from './mcp/connectRegistration.js';
import { getConnectMcpState } from './mcp/tunnelMode.js';
import { startDotWakeDispatcher } from '@propr/core';
import { createServer, Server as HttpServer } from 'http';
import cors from 'cors';
import { apiSecurityHeaders, bodyParserErrorHandler, installApiFinalHandler } from './apiErrorBoundary.js';
import { createClient, RedisClientType } from 'redis';
import { Queue } from 'bullmq';
import 'dotenv/config';
import { Redis, RedisOptions } from 'ioredis';
import { authenticateSocketRequest, createFlySetupSessionHandler, setupAuth } from './auth.js';
import { FLY_SETUP_SESSION_PATH, type FlySetupSession } from './flySetupSession.js';
import { configureDemoMode, createDemoRedisClient, demoModeReadOnlyMiddleware } from './demoMode.js';
import { resolveGithubAuthMode, resolveGithubEventIntakeMode, validateIntakeModePrerequisites } from '@propr/shared';
import { initSocketService, closeSocketService } from './services/socketService.js';
import { installRepositoryEventAppendHook } from './services/repositoryEventWait.js';
import { CORS_PREFLIGHT_MAX_AGE_SECONDS, corsRejectionHandler, createConnectStorageCorsMiddleware, createCorsOriginValidator, isTrustedMcpWebOrigin, type CorsOriginValidator } from './corsValidation.js';
import {
  createStatusRoutes, createTaskRoutes,
  createTaskHistoryRoutes, createLiveDetailsRoutes,
  createFileChangesRoutes, createConfigRoutes,
  createTaskAssignmentRoutes,
  createQueueRoutes, createAgentRunAdmissionRoutes, createExecutionRoutes,
  createDockerRoutes, createGitHubRoutes,
  createLLMMetricsRoutes, createLlmLogsRoutes,
  createPlannerRoutes, createRelevanceRoutes,
  createAgentRoutes, createAgentLoginRoutes,
  createAgentVersionRoutes,
  createStatsRoutes,
  createReviewScoreRoutes,
  createPullRequestReadinessRoutes,
  createRepositoryEventRoutes,
  createCostExportRoutes,
  createAnalyticsCache,
  createDashboardRoutes,
  createSummaryBrowserRoutes,
  createRepoChatRoutes,
  createRepoImprovementsRoutes,
  createRepoTodoRoutes,
  createUserRepoPreferencesRoutes,
  createAgentRuntimeRoutes, createNotificationRoutes,
  createAdminRoutes,
  createAdminMcpRoutes,
  createIdleShutdownRoutes,
  createGoalRoutes,
  createAutomationDefinitionRoutes,
  automationDefinitionAttachmentUpload,
  createVisualPreviewAuthRoutes,
  createFollowupHandoffRoutes,
  createDefaultFollowupHandoffDeps,
  createVoiceRoutes,
  createInstanceCatalogRoutes,
  createDesktopAuthRoutes,
  createActiveWorkRoutes,
  attachmentUpload,
  goalAttachmentUpload,
  registerHostedFleetRoutes
} from './routes/index.js';
import { agentLoginSessionManager } from './services/agentLoginSessionManager.js';
import { checkAndExecuteDelayedReindex } from './routes/indexingQueueHelpers.js';
import {
  agentIntakePausedMessage,
  readAgentIntakeSkipBlocker,
  type AgentIntakeBlocker,
  bootstrapEnvironmentSettings,
  detectBotUsername,
  getFollowupKeywords,
  createManagedPreviewStorageClient,
  generateCorrelationId,
  processWebhookEvent,
  initializeWebhookHandler,
  installIssueDispatchPublication,
  registerEpicTrackingIssueLandingSubscriber,
  enablePullRequestStatusSync,
  enableConfigReadCache,
  invalidateConfigReadCache,
  setGitHubRateBudgetStorage,
  WRITE_GITHUB_RATE_WINDOW,
  buildRedisRuntimeConfig,
  db,
  reloadConfigs,
  isMonitoredRepository,
  processDetectedIssue as processDetectedIssueBase,
  handleCommentDeleted,
  handleCommentEdited,
  processCommentEvent,
  closeUltrafixStateRedis,
  getActiveTasksForPR,
  AGENT_RUNTIME_BUILD_QUEUE_NAME,
  notificationService,
  queueSubmissionIntakeEvidence,
  runMigrations,
  FlyMachinesRuntime
} from '@propr/core';
import { initializeUltrafix } from './services/ultrafixInit.js';
import type { WebhookEventType, DetectedIssue, CommentPayload, CommentEventConfig, CommentEventType, DeliveryDisposition } from '@propr/core';
import { handleWebhookRequest } from './webhookHandler.js';
import { stopTaskExecution } from './routes/dockerRoutes.js';
import { initializePushSubscriptionMaintenance } from './services/pushSubscriptionMaintenance.js';
import { resolveInstanceWebPushConfiguration } from './services/instanceWebPushConfiguration.js';
import { WEB_PUSH_CONFIGURATION_WARNINGS, type ValidatedWebPushConfiguration } from './services/webPushConfiguration.js';
import { assertInstanceAdministratorConfigured, resolveDurableInstanceAuthorization } from './authorization.js';
import { resolveApiListenHost } from './listenAddress.js';
import { mountStaticUi, publicOriginOf, resolveStaticUi } from './staticUi.js';
import {
  configureApiProxyTrust,
  createApiRequestRateLimiter,
  createDiscoveryRequestRateLimiter,
  createOperatorRequestRateLimiter,
  createWebhookRequestRateLimiter,
} from './requestRateLimits.js';
import { desktopAuthService } from './desktopAuthService.js';
import { prohibitApiResponseCaching } from './apiCacheControl.js';
import { createApiPerformanceTimingMiddleware } from './apiPerformanceTiming.js';
import { startConfigReloadSubscription, type ConfigReloadSubscription } from './services/configReloadSubscription.js';
import {
  assertNoDuplicateRoutes,
  createManagementRouteEntries,
  createMemberCatalogRouteEntries,
  createOperationalRouteEntries,
  registerRouteEntries,
} from './routeRegistry.js';
import { createAgentRunInternalRoutes } from './routes/agentRunInternalRoutes.js';
import { createIdleShutdownRouteEntries } from './idleShutdownRouteRegistry.js';
import { createProprUpdateRouteEntries } from './proprUpdateRouteRegistry.js';
import { createProprUpdateRoutes } from './routes/proprUpdateRoutes.js';
import { createReleaseChecker } from './services/proprUpdate/releaseChecker.js';
import { createDevChannelChecker } from './services/proprUpdate/devChannel.js';
import { createUpdateStore } from './services/proprUpdate/updateStore.js';
import { readUpdateRunningWork } from './services/proprUpdate/runningWork.js';
import { createFlySelfUpdate, notifyFlyUpdateOutcome, reconcileFlyUpdateAtBoot } from './services/proprUpdate/flySelfUpdate.js';
import { notifyAdministratorsOfFlyUpdate } from './services/proprUpdate/flyUpdateNotice.js';
import { createInstanceSpritesRouteEntries } from './instanceSpritesRouteRegistry.js';
import { readTrackedSprites } from './services/spritePoolStatus.js';
import { createInstanceSpritesRoutes } from './routes/instanceSpritesRoutes.js';
import { createRunnerRouteEntries } from './runnerRouteRegistry.js';
import { createRunnerRoutes } from './routes/runnerRoutes.js';
import { CONFIG_EVENT_CHANNEL as RUNNER_CONFIG_EVENT_CHANNEL, createRunnerOperations, setSharedRunnerOperations, sharedRunnerOperations } from './services/runnerOperations.js';
import { createIdleActivityMiddleware, createWakeHandler, startApiIdleShutdown } from './idleShutdownIntegration.js';
import { startRunnerSessions } from './runnerSessionSetup.js';
import { registerDesktopApiBoundary } from './desktopApiBoundary.js';
import {
  startVisualPreviewOAuthRefreshScheduler,
  type VisualPreviewOAuthRefreshScheduler,
} from './services/visualPreviewOAuth.js';
import { createVoiceBriefingService } from './services/voiceBriefingService.js';
import {
  startNotificationBackgroundService,
  type NotificationBackgroundService,
} from './services/notificationBackgroundService.js';

type ShutdownTask = { name: string; close: () => Promise<unknown> };

const demoMode = configureDemoMode();

function buildRedisUrlFromOptions(options: RedisOptions): string {
  const protocol = options.tls ? 'rediss' : 'redis';
  const host = options.host || 'redis';
  const port = options.port || 6379;
  const credentials = options.username
    ? `${encodeURIComponent(options.username)}:${encodeURIComponent(options.password || '')}@`
    : options.password
      ? `:${encodeURIComponent(options.password)}@`
      : '';
  const database = typeof options.db === 'number' ? `/${options.db}` : '';

  return `${protocol}://${credentials}${host}:${port}${database}`;
}

function getRedisRuntimeConfig(): { url: string; options: RedisOptions } {
  const runtimeConfig = buildRedisRuntimeConfig();
  return {
    url: runtimeConfig.url || buildRedisUrlFromOptions(runtimeConfig.options),
    options: { ...runtimeConfig.options }
  };
}

async function closeResources(tasks: ShutdownTask[]): Promise<void> {
  const results = await Promise.allSettled(tasks.map(async ({ close }) => close()));
  results.forEach((result, index) => {
    if (result.status === 'rejected') {
      console.error(`Failed to close ${tasks[index].name}:`, result.reason);
    }
  });
}

const redisRuntimeConfig = getRedisRuntimeConfig();
const ioRedisClient = demoMode ? null : new Redis(redisRuntimeConfig.url, redisRuntimeConfig.options);

const MODEL_LABEL_PATTERN = process.env.MODEL_LABEL_PATTERN || '^llm-(.+)$';

function getCommentConfig(blocker?: AgentIntakeBlocker): CommentEventConfig {
    return {
        redisClient: getIoRedisClient(),
        PR_FOLLOWUP_TRIGGER_KEYWORDS: getFollowupKeywords(),
        MODEL_LABEL_PATTERN,
        readIntakeBlocker: blocker ? async () => blocker : readIntakeBlocker,
        processCommentEvent,
    };
}

function getIoRedisClient(): Redis {
  if (!ioRedisClient) throw new Error('Redis is disabled in demo mode');
  return ioRedisClient;
}

// Intake skips only real blockers; deliveries during worker startup are queued.
const readIntakeBlocker = () => readAgentIntakeSkipBlocker(getIoRedisClient());

const processDetectedIssue = (issue: DetectedIssue, correlationId: string): Promise<void | DeliveryDisposition> =>
  processDetectedIssueBase(issue, correlationId, getIoRedisClient() as unknown as Parameters<typeof processDetectedIssueBase>[2]);
const processCommentEventWrapper = (
  payload: CommentPayload, eventType: CommentEventType, correlationId: string, blocker?: AgentIntakeBlocker,
): Promise<void | DeliveryDisposition> => processCommentEvent(payload, eventType, correlationId, getCommentConfig(blocker));
const handleCommentDeletedWrapper = (payload: CommentPayload, eventType: CommentEventType, correlationId: string): Promise<void> => handleCommentDeleted(payload, eventType, correlationId, getCommentConfig());
const handleCommentEditedWrapper = (payload: CommentPayload, eventType: CommentEventType, correlationId: string, blocker?: AgentIntakeBlocker): Promise<void> =>
  handleCommentEdited(payload, eventType, correlationId, getCommentConfig(blocker));

export const app = express();
app.disable('x-powered-by');
// JSON for every error and unmatched route, after every layer including late mounts.
installApiFinalHandler(app);
app.use(apiSecurityHeaders);
app.use(refusePublicFleetData);
registerFlyOriginProof(app);
// Opt-in idle shutdown: in-flight requests keep the instance awake, and the
// Connect wake ping (or any first request) names what woke it.
app.use(createIdleActivityMiddleware(() => ioRedisClient));
app.post('/wake', createWakeHandler(() => ioRedisClient));

// All-in-one mode serves the built UI on the API origin (no separate UI
// container). Mounted ahead of CORS and the /api limiters; server-owned paths
// always fall through to their routes.
const staticUi = resolveStaticUi();
if (staticUi.enabled && staticUi.distDir) {
  mountStaticUi(app, { distDir: staticUi.distDir, publicApiUrl: staticUi.publicApiUrl });
  console.log(`Serving the Web UI from ${staticUi.distDir}`);
} else if (process.env.PROPR_SERVE_UI !== undefined || process.env.PROPR_UI_DIST_DIR !== undefined) {
  console.warn(`Web UI serving requested but disabled: ${staticUi.reason}`);
}
const servedUiOrigin = staticUi.enabled ? publicOriginOf(process.env.API_PUBLIC_URL) : undefined;
const PORT = Number(process.env.DASHBOARD_API_PORT || 4000);
const HOST = resolveApiListenHost();

configureApiProxyTrust(app);

// This is the earliest `/api` response boundary. Keep it before CORS and every
// global or route limiter so success, failure, and saturation responses cannot
// be cached by a browser or intermediary.
app.use('/api', prohibitApiResponseCaching);

// Disabled by default. When sampled, this remains ahead of CORS, limiting, body
// parsing, sessions and Passport without recording any request contents.
app.use('/api', createApiPerformanceTimingMiddleware());

if (!process.env.FRONTEND_URL) {
  console.error('FRONTEND_URL environment variable is required');
  process.exit(1);
}

// Allow all subdomains of COOKIE_DOMAIN for CORS to support PR preview environments
// that share sessions via cross-subdomain cookies
const cookieDomain = process.env.COOKIE_DOMAIN;
// CORS origin validation function - shared between Express and Socket.IO
let validateCorsOrigin: ReturnType<typeof createCorsOriginValidator>;
try {
  validateCorsOrigin = createCorsOriginValidator(process.env.FRONTEND_URL, cookieDomain);
} catch {
  console.error(`FRONTEND_URL must be a valid URL, got: ${process.env.FRONTEND_URL}`);
  process.exit(1);
}

// Mark even parser/rate-limit/error responses at the instance boundary.
app.use('/api/mcp', (req, res, next) => { if (isMcpEnabledSync()) { mcpResponseHeaders(req, res, next); } else { next(); } });

app.use(createConnectStorageCorsMiddleware());

app.use((req, res, next) => {
  if (res.locals.connectStorageCors) { next(); return; }
  // Server-rendered MCP consent forms submit on the API's own public origin,
  // which can differ from FRONTEND_URL. Known remote MCP web clients also need
  // their exact origin accepted at the bearer-authenticated MCP endpoint. Keep
  // the cookie-authenticated REST and Socket.IO CORS policy intact.
  // Validate inside the callback and never pass a request-derived string as
  // the `origin` option: the `cors` package echoes an allowed origin back
  // verbatim, so reflecting `req.get('origin')` would read as a permissive,
  // user-controlled configuration even when it is gated by an allowlist.
  const mcpOrigin = getMcpOriginSync();
  const validateRequestCorsOrigin: CorsOriginValidator = (origin, callback) => {
    // The UI served by this API (all-in-one) is same-origin with it, even when
    // FRONTEND_URL names a different (e.g. hosted) UI origin.
    if (servedUiOrigin && origin === servedUiOrigin) {
      callback(null, true);
      return;
    }
    if (req.path.startsWith('/mcp/') && mcpOrigin && origin === mcpOrigin) {
      callback(null, true);
      return;
    }
    if (isTrustedMcpWebOrigin(req.path, origin)) {
      callback(null, true);
      return;
    }
    validateCorsOrigin(origin, callback);
  };
  cors({
    origin: validateRequestCorsOrigin,
    // The validator answers only true or a rejection, so a request with an
    // Origin that reaches the headers is an allowed one. Without an Origin no
    // credentialed cross-origin read exists to permit.
    credentials: req.get('origin') !== undefined,
    maxAge: CORS_PREFLIGHT_MAX_AGE_SECONDS,
  })(req, res, next);
});
// The `cors` package forwards rejected origins as middleware errors. Handle
// those immediately so Express never renders its development HTML error page
// (which contains stack traces and container paths).
app.use(corsRejectionHandler);

app.use('/api', createApiRequestRateLimiter());
setupWebhookRoute();
// Plugin webhooks read their raw body: registered before the JSON parser and the session middleware.
let pluginWebhooks: { runner: PluginWebhookRunner; receiver: PluginWebhookReceiver } | undefined;
app.post('/api/plugins/:installationKey/hooks/:webhookName', ...createPluginWebhookHandlers(() => (demoMode ? null : pluginWebhooks?.receiver ?? null)));

const defaultJsonParser = express.json({ limit: '1mb' });
app.use((req, res, next) => {
  // The archive parser is installed at its route, after the member guard.
  if (req.method === 'POST' && /^\/api\/instance\/extensions\/v1\/skills\/archive\/?$/i.test(req.path)) return next();
  // MCP parses at its endpoint with its own documented bound (mcpJsonParser).
  if (isMcpEndpointPath(req.path)) return next();
  return defaultJsonParser(req, res, next);
});
app.use(bodyParserErrorHandler);

// Register demo read-only protection before routes so future mutating /api routes,
// including auth-adjacent endpoints, cannot bypass it by ordering.
app.use('/api', demoModeReadOnlyMiddleware);

// Narrow pre-member route: independent controller body signature is mandatory.
app.post('/api/agent-runtime/repository-image-controller', createOperatorRequestRateLimiter(), createRepositoryImageControllerHandler({ demo: () => demoMode }));

const socketAuthMiddleware = setupAuth(app, demoMode);

let redisClient: RedisClientType;
let taskQueue: Queue;
let runtimeBuildQueue: Queue;
let configReloadSubscription: ConfigReloadSubscription | undefined;
let invalidateStatusAgentCache: (() => void) | undefined;
let dashboardReads: DashboardReadService | undefined;
let fleetDataListener: ReturnType<typeof startConfiguredFleetData> = Promise.resolve(undefined);
let notificationBackground: NotificationBackgroundService | undefined;
let webPushDispatcherConfigured = false;
let resolvedWebPushConfiguration: ValidatedWebPushConfiguration = { configured: false, issue: 'disabled' };
let desktopPairingCleanupTimer: NodeJS.Timeout | undefined;
let visualPreviewOAuthRefreshScheduler: VisualPreviewOAuthRefreshScheduler | undefined;
let connectMcpRegistration: ConnectRegistrationManager | undefined;
let stopApiIdleShutdown: (() => Promise<void>) | undefined;
let runnerSessions: ReturnType<typeof startRunnerSessions> | undefined;

function createDemoTaskQueue(): Queue {
  return {
    add: async () => { throw new Error('Task queue is disabled in demo mode'); },
    close: async () => undefined,
    getWaitingCount: async () => 0,
    getActiveCount: async () => 0, getJobs: async () => [],
    getCompletedCount: async () => 0,
    getFailedCount: async () => 0,
    getDelayedCount: async () => 0,
    getJob: async () => null,
  } as unknown as Queue;
}

export async function initRedis(): Promise<void> {
  if (demoMode) {
    redisClient = createDemoRedisClient();
    taskQueue = createDemoTaskQueue();
    runtimeBuildQueue = createDemoTaskQueue();
    console.log('Demo mode: Redis and task queue clients are disabled; using read-only in-memory facades');
    return;
  }

  redisClient = createClient({
    url: redisRuntimeConfig.url
  });
  
  redisClient.on('error', (err) => console.error('Redis Client Error', err));
  await redisClient.connect();
  
  await checkApiQueueLayouts(getIoRedisClient());
  const queueName = process.env.GITHUB_ISSUE_QUEUE_NAME || 'github-issue-processor';
  taskQueue = protectStorageQueue(new Queue(queueName, {
    connection: getIoRedisClient()
  }));
  runtimeBuildQueue = new Queue(AGENT_RUNTIME_BUILD_QUEUE_NAME, {
    connection: getIoRedisClient()
  });
  await runtimeBuildQueue.setGlobalConcurrency(1);
  
  console.log('Connected to Redis');
}

let readSystemStatus: (() => Promise<Record<string, unknown>>) | undefined;

export function setupRoutes(): void {
  const statusRoutes = createStatusRoutes({
    redisClient,
    ...(demoMode ? {} : { readRunners: () => sharedRunnerOperations(db).list() }),
    readAgentIntakeWarning: demoMode ? undefined : async () => {
      const blocker = await readIntakeBlocker();
      return blocker ? agentIntakePausedMessage(blocker) : undefined;
    },
    ...(notificationBackground === undefined ? {} : {
      projectSystemSnapshot: (
        snapshot: Record<string, unknown> & { timestamp: string },
        additionalAdministratorIds: readonly string[],
      ) => notificationBackground!.projectSystemSnapshot(snapshot, additionalAdministratorIds),
    }),
  });
  const queueRoutes = createQueueRoutes({ redisClient, taskQueue });
  readSystemStatus = async () => {
    const snapshot = await statusRoutes.getStatusSnapshot();
    // Health notifications must keep advancing when connected clients consume
    // snapshots and no longer call the HTTP route that also projects them.
    void notificationBackground?.projectSystemSnapshot(snapshot, []).catch(error => {
      console.warn('Failed to project pushed system health notifications:', error);
    });
    return snapshot;
  };
  invalidateStatusAgentCache = statusRoutes.invalidateAgentStatusCache;
  const desktopAuthRoutes = createDesktopAuthRoutes();
  // INTENTIONALLY UNAUTHENTICATED: compatibility/discovery and the bounded
  // pairing bootstrap, poll, and browser entry are registered before the guard.
  // They return only compatibility/capability metadata or pairing state gated by
  // a high-entropy secret; all operational routes below remain authenticated.
  app.get('/api/compatibility', createDiscoveryRequestRateLimiter(), statusRoutes.getCompatibility);
  // Machine-to-machine bootstrap verification has its own narrow service
  // credential and deliberately does not depend on a customer's OAuth session.
  // Register before registerDesktopApiBoundary installs the shared API guard;
  // registration is a no-op unless Fleet control was enabled at startup. The
  // general /api request limiter is mounted at module load, before setupRoutes
  // runs, so these handlers and extension MCP calls share the global IP-keyed limiter.
  registerHostedFleetRoutes(app, {
    operationalStatus: statusRoutes.readStatusSnapshot,
    queueStatus: queueRoutes.collectQueueStats
  });
  const extensionRoutes = createExtensionLibraryRoutes();
  app.post('/api/extensions/mcp/:serverName', extensionRoutes.gateway);
  // INTENTIONALLY UNAUTHENTICATED: ProPR's public OAuth Client ID Metadata
  // Document. Its URL is the client id authorization servers fetch; it holds
  // only ProPR's name and this instance's redirect URI.
  app.get('/api/instance/extensions/v1/oauth/client-metadata.json', extensionRoutes.clientMetadata);
  // MCP authenticates its own bearer tokens before the shared API guard.
  mountMcp(app, { db, taskQueue, redisClient, runtimeBuildQueue, scopedTokenPreflight: checkScopedAgentToken });
  // INTENTIONALLY UNAUTHENTICATED: a runner's enrolment exchange. The
  // one-time, short-lived enrolment token an administrator issued is the
  // credential; it is compared in constant time and consumed on success.
  // One runner read model per process: routes, MCP and the status snapshot share its caches and at-limit tracking.
  setSharedRunnerOperations(createRunnerOperations({
    database: db,
    publishConfigUpdate: async () => {
      await redisClient.publish(RUNNER_CONFIG_EVENT_CHANNEL, JSON.stringify({ type: 'config_update', subtype: 'settings_update', timestamp: Date.now() }));
    },
  }));
  const runnerRoutes = createRunnerRoutes({ database: db });
  app.post('/api/runners/enrol', createDiscoveryRequestRateLimiter(), runnerRoutes.enrol);
  // A provisioned machine's one-time bootstrap code (runner providers) is the credential: it is redeemed once for the machine's enrolment token.
  app.post('/api/runners/bootstrap', createDiscoveryRequestRateLimiter(), runnerRoutes.bootstrap);
  // Starts plans that wait for prerequisite plans once those land.
  if (!demoMode) installPlanStartRunner();
  // Worker-only: run-scoped MCP grants for agent containers, authenticated by
  // an HMAC signed with SYSTEM_TASK_SECRET instead of a browser session.
  const agentRunInternalRoutes = createAgentRunInternalRoutes({ database: db });
  app.post('/api/internal/agent-runs/:runId/mcp-grants', createDiscoveryRequestRateLimiter(), agentRunInternalRoutes.issueGrant);
  app.post('/api/internal/agent-runs/:runId/mcp-grants/revoke', createDiscoveryRequestRateLimiter(), agentRunInternalRoutes.revokeGrant);
  registerDesktopApiBoundary(app, {
    discovery: statusRoutes.getDesktopDiscovery,
    startPairing: desktopAuthRoutes.startPairing,
    pollPairing: desktopAuthRoutes.pollPairing,
    activatePairing: desktopAuthRoutes.activatePairing,
    cancelPairing: desktopAuthRoutes.cancelPairing,
    openPairingApproval: desktopAuthRoutes.openPairingApproval,
    revokeCurrentToken: desktopAuthRoutes.revokeCurrentToken,
  });
  app.get('/api/desktop/pairings/:pairingId/approval', desktopAuthRoutes.browserSessionGuard, desktopAuthRoutes.getPairingApproval);
  app.post('/api/desktop/pairings/:pairingId/approve', desktopAuthRoutes.browserSessionGuard, desktopAuthRoutes.approvalOriginGuard, desktopAuthRoutes.approvePairing);
  app.get('/api/desktop/tokens', desktopAuthRoutes.listTokens);
  app.delete('/api/desktop/tokens/:tokenId', desktopAuthRoutes.revokeToken);
  const repositoryMediaRoutes = createRepositoryMediaRoutes({ db });
  const previewMediaRoutes = createPreviewMediaRoutes();
  const taskRoutes = createTaskRoutes({ db, taskQueue });
  const taskHistoryRoutes = createTaskHistoryRoutes({ redisClient, taskQueue, db });
  const liveDetailsRoutes = createLiveDetailsRoutes({ redisClient, db, taskQueue });
  const fileChangesRoutes = createFileChangesRoutes({ db, redisClient, taskQueue });
  const taskAssignmentRoutes = createTaskAssignmentRoutes({ db });
  const configRoutes = createConfigRoutes({ redisClient });
  const executionRoutes = createExecutionRoutes({ redisClient, db });
  const dockerRoutes = createDockerRoutes({ redisClient });
  const githubRoutes = createGitHubRoutes({ redisClient, taskQueue, db });
  const llmMetricsRoutes = createLLMMetricsRoutes();
  const llmLogsRoutes = createLlmLogsRoutes({ db });
  const plannerRoutes = createPlannerRoutes({ db });
  const relevanceRoutes = createRelevanceRoutes();
  const agentRoutes = createAgentRoutes(redisClient);
  const agentLoginRoutes = createAgentLoginRoutes();
  // The all-time delivery and review-quality aggregations read every PR's history; both routes share one short-lived copy.
  const analyticsCache = createAnalyticsCache();
  const statsRoutes = createStatsRoutes({ db, cachePrice: officialCachePrice, analyticsCache });
  const reviewScoreRoutes = createReviewScoreRoutes({ db, analyticsCache });
  const pullRequestReadinessRoutes = createPullRequestReadinessRoutes({ db });
  const repositoryEventRoutes = createRepositoryEventRoutes({ db });
  // Journal appends committed in this process wake repository event waiters at once.
  void installRepositoryEventAppendHook();
  const costExportRoutes = createCostExportRoutes({ db });
  const dashboardRoutes = createDashboardRoutes({
    db, redisClient, taskQueue, completedRows: dashboardReads?.load,
    narrativeModel: dashboardNarrativeModel, isSummaryEnabled: isDashboardSummaryEnabled,
    readAgentIntake: demoMode ? undefined : repository => readDashboardAgentIntake(getIoRedisClient(), repository),
  });
  const summaryBrowserRoutes = createSummaryBrowserRoutes();
  const repoChatRoutes = createRepoChatRoutes();
  const repoImprovementsRoutes = createRepoImprovementsRoutes();
  const repoTodoRoutes = createRepoTodoRoutes();
  const userRepoPreferencesRoutes = createUserRepoPreferencesRoutes();
  const agentRuntimeRoutes = createAgentRuntimeRoutes({ getRuntimeBuildQueue: () => runtimeBuildQueue });
  const usageTipsRoutes = createUsageTipsRoutes();
  const agentExecutionCapabilityRoutes = createAgentExecutionCapabilityRoutes();
  const notificationRoutes = createNotificationRoutes({ webPushDispatcherConfigured, resolvedWebPushConfiguration });
  const voiceBriefingService = createVoiceBriefingService({
    database: db,
    taskQueue,
    notificationService,
  });
  const voiceRoutes = createVoiceRoutes({ briefingService: voiceBriefingService });
  const adminRoutes = createAdminRoutes();
  const followupHandoffRoutes = createFollowupHandoffRoutes(createDefaultFollowupHandoffDeps());
  app.get('/api/instance/mcp/setup', createMcpSetupHandler(db));
  const adminMcpRoutes = createAdminMcpRoutes({ database: db, redisClient });
  const idleShutdownRoutes = createIdleShutdownRoutes({ redisClient });
  // Release check (#4118): cached, in the background, never on the startup path.
  const releaseChecker = createReleaseChecker();
  // The development channel (#4119): the latest nightly build of main, and how it relates to the running build in git history.
  const devChannel = createDevChannelChecker({ latestRelease: () => releaseChecker.status().latest });
  const updateStore = createUpdateStore();
  if (!demoMode) {
    try {
      reconcileFlyUpdateAtBoot(updateStore);
      // An update rolled back by itself (or a rollback nobody watched that failed) is told to administrators once.
      void notifyFlyUpdateOutcome(updateStore, notifyAdministratorsOfFlyUpdate(db))
        .catch(error => console.warn('[update] Could not notify administrators of the last Fly update:', (error as Error).message));
    } catch (error) {
      console.warn('[update] Could not read the last Fly update record:', (error as Error).message);
    }
    releaseChecker.status();
  }
  const proprUpdateRoutes = createProprUpdateRoutes({
    releases: releaseChecker,
    devChannel,
    fly: createFlySelfUpdate({ store: updateStore, releases: releaseChecker, devChannel }),
    runningWork: () => readUpdateRunningWork(redisClient),
  });
  const instanceSpritesRoutes = createInstanceSpritesRoutes({
    redis: redisClient,
    credentials: async () => (await import('@propr/core')).instanceSpriteCredentials(),
    readTrackedSprites: (key, prefix) => readTrackedSprites(redisClient, key, prefix),
  });
  const visualPreviewAuthRoutes = createVisualPreviewAuthRoutes({
    managedStorage: createManagedPreviewStorageClient(() => redisClient.get(ROUTING_STATUS_REDIS_KEY)),
  });
  const instanceCatalogRoutes = createInstanceCatalogRoutes();
  const storageService = createDefaultStorageService();
  const storageRoutes = createInstanceStorageRoutes(storageService);
  // Management-only Unix transport; no customer/tunnel route is registered.
  fleetDataListener = demoMode ? Promise.resolve(undefined) : startConfiguredFleetData(storageService, actorId => resolveDurableInstanceAuthorization(String(actorId)));
  // Background work is bounded/coalesced; no startup deletion or live-data scan.
  const storageSweep = setInterval(() => {
    void storageService.sweep().catch(() => undefined);
  }, 60_000);
  storageSweep.unref();
  const agentVersionRoutes = createAgentVersionRoutes();
  const activeWorkRoutes = createActiveWorkRoutes({ db, taskQueue });
  const taskSubmissionRoutes = createTaskSubmissionRoutes({ db, services: demoMode ? {} : { intake: queueSubmissionIntakeEvidence(() => taskQueue, getIoRedisClient) } });
  const goalRoutes = createGoalRoutes({ db, taskQueue, redisClient });
  const automationDefinitionRoutes = createAutomationDefinitionRoutes({ db, redisClient });

  app.use([...GOAL_TASK_GUARD_MOUNTS], goalRoutes.requireGoalTaskOwnership);

  const operationalRoutes = createOperationalRouteEntries({
    activeWorkRoutes,
    agentRunAdmissionRoutes: createAgentRunAdmissionRoutes({ db, taskQueue, redisClient, ...(demoMode ? {} : { readRunners: () => sharedRunnerOperations(db).list() }) }),
    automationDefinitionRoutes,
    dashboardRoutes,
    dockerRoutes,
    executionRoutes,
    fileChangesRoutes,
    githubRoutes,
    goalRoutes,
    liveDetailsRoutes,
    llmLogsRoutes,
    llmMetricsRoutes,
    notificationRoutes,
    plannerRoutes,
    previewMediaRoutes,
    queueRoutes,
    relevanceRoutes,
    repoChatRoutes,
    repoImprovementsRoutes,
    repoTodoRoutes,
    repositoryMediaRoutes,
    reviewScoreRoutes,
    pullRequestReadinessRoutes,
    repositoryEventRoutes,
    costExportRoutes,
    statsRoutes,
    statusRoutes,
    summaryBrowserRoutes,
    taskAssignmentRoutes,
    taskHistoryRoutes,
    taskRoutes,
    taskSubmissionRoutes,
    usageTipsRoutes,
    agentExecutionCapabilityRoutes,
    userRepoPreferencesRoutes,
    voiceRoutes,
    taskSubmissionUpload,
    goalAttachmentUpload,
    attachmentUpload,
    automationDefinitionAttachmentUpload,
  });
  const routes = [
    ...operationalRoutes,
    ...createStorageRouteEntries(storageRoutes),
    ...createPluginRouteEntries(createPluginRoutes(), createPluginActivityRoutes(), createPluginWebhookAdminRoutes()),
    ...createMemberCatalogRouteEntries({ instanceCatalogRoutes }),
    ...createIdleShutdownRouteEntries(idleShutdownRoutes),
    ...createProprUpdateRouteEntries(proprUpdateRoutes),
    ...createInstanceSpritesRouteEntries(instanceSpritesRoutes),
    ...createRunnerRouteEntries(runnerRoutes),
    createScopedTokenPreflightRoute(createOperatorRequestRateLimiter()),
    ...createManagementRouteEntries({
      adminRoutes,
      adminMcpRoutes,
      agentLoginRoutes,
      agentRuntimeRoutes,
      agentVersionRoutes,
      configRoutes,
      followupHandoffRoutes,
      operatorRateLimiter: createOperatorRequestRateLimiter(),
      visualPreviewAuthRoutes,
    }),
  ];
  assertNoDuplicateRoutes(routes);
  registerRouteEntries(app, routes);
  app.use('/api/agents', agentRoutes.router);
  app.get('/api/instance/extensions/v1', extensionRoutes.list);
  app.post('/api/instance/extensions/v1/library', extensionRoutes.save);
  app.post('/api/instance/extensions/v1/items/enabled', extensionRoutes.setEnabled);
  app.post('/api/instance/extensions/v1/secrets', extensionRoutes.replaceSecret);
  app.get('/api/instance/extensions/v1/history', extensionRoutes.history);
  app.post('/api/instance/extensions/v1/validate', extensionRoutes.validate);
  app.post('/api/instance/extensions/v1/skills/archive', express.json({ limit: '7mb' }), extensionRoutes.importArchive);
  app.post('/api/instance/extensions/v1/skills/github', extensionRoutes.importGithub);
  app.post('/api/instance/extensions/v1/skills/github/sync', extensionRoutes.syncGithub);
  app.post('/api/instance/extensions/v1/skills/github/update-source', extensionRoutes.updateGithubSource);
  app.post('/api/instance/extensions/v1/skills/github-source', extensionRoutes.githubSource);
  app.post('/api/instance/extensions/v1/tools/discover', extensionRoutes.discoverTools);
  app.post('/api/instance/extensions/v1/packages/resolve', extensionRoutes.resolvePackage);
  app.post('/api/instance/extensions/v1/oauth/check', extensionRoutes.oauthCheck);
  app.post('/api/instance/extensions/v1/oauth/start', extensionRoutes.oauthStart);
  app.post('/api/instance/extensions/v1/oauth/disconnect', extensionRoutes.oauthDisconnect);
  app.get('/api/instance/extensions/v1/oauth/audit', extensionRoutes.oauthAudit);
  app.get('/api/instance/extensions/v1/oauth/callback', extensionRoutes.oauthCallback);
}

function setupWebhookRoute(): void {
  if (demoMode) {
    app.post('/webhook', createWebhookRequestRateLimiter(), express.raw({ type: 'application/json' }), (_req: Request, res: Response) => {
      res.status(403).send('Webhook processing is disabled in demo mode.');
    });
    console.log('[webhook] Webhook endpoint disabled in demo mode');
    return;
  }

  const { mode: intakeMode, warnings } = resolveGithubEventIntakeMode({
    eventIntakeMode: process.env.GITHUB_EVENT_INTAKE_MODE,
    enableGithubWebhooks: process.env.ENABLE_GITHUB_WEBHOOKS,
  });
  for (const warning of warnings) console.warn(`[webhook] ${warning}`);

  if (intakeMode !== 'direct_webhook') {
    console.log(`[webhook] Webhook endpoint disabled (GITHUB_EVENT_INTAKE_MODE is "${intakeMode}", not "direct_webhook")`);
    return;
  }

  // Validate the FULL direct_webhook prerequisites before exposing POST /webhook,
  // not just GH_WEBHOOK_SECRET. Direct webhook requires an own GitHub App (app auth
  // mode) to process deliveries — the API must not start with a registered webhook
  // endpoint in a partially-valid setup (e.g. relay auth + a secret), which would
  // accept signed deliveries it cannot service. We reuse the same shared validator
  // the daemon boot path and `propr check` use, so all three agree on what
  // direct_webhook needs.
  const { mode: authMode } = resolveGithubAuthMode({
    demoMode: false, // demo mode short-circuits above; here we are always non-demo.
    ghAuthMode: process.env.GH_AUTH_MODE,
    relayUrl: process.env.PROPR_GH_RELAY_URL,
    relayToken: process.env.PROPR_GH_RELAY_TOKEN,
    appId: process.env.GH_APP_ID,
    privateKeyPath: process.env.GH_PRIVATE_KEY_PATH,
    installationId: process.env.GH_INSTALLATION_ID,
  });
  const { errors } = validateIntakeModePrerequisites({
    intakeMode,
    authMode,
    routingUrl: process.env.PROPR_ROUTING_URL,
    relayUrl: process.env.PROPR_GH_RELAY_URL,
    relayToken: process.env.PROPR_GH_RELAY_TOKEN,
    webhookSecret: process.env.GH_WEBHOOK_SECRET,
  });
  if (errors.length > 0) {
    throw new Error(`[webhook] GITHUB_EVENT_INTAKE_MODE is "direct_webhook" but its prerequisites are not met. Refusing to start:\n  - ${errors.join('\n  - ')}`);
  }
  // The processor below (processWebhookEvent) is backed by the handler registered
  // via initializeWebhookHandler in start(), in this same API process — so a
  // direct_webhook delivery accepted here is processed in-process, not forwarded
  // to the daemon. The daemon's own handler registration is for the routing path.
  app.post('/webhook', createWebhookRequestRateLimiter(), express.raw({ type: 'application/json' }), async (req: Request, res: Response) => {
    const correlationId = generateCorrelationId();
    try {
      await handleWebhookRequest(req, res, {
        webhookSecret: process.env.GH_WEBHOOK_SECRET,
        redis: redisClient,
        processor: async (payload, event, cid, deliveryId) => {
          await processWebhookEvent(payload, event as WebhookEventType, cid, { directDeliveryId: deliveryId });
        },
        correlationId,
        mergedPRTaskCanceller: {
          getActiveTasksForPR,
          stopTask: (taskIdOrJobId, context) => stopTaskExecution(taskIdOrJobId, { redisClient, ...context }),
        },
      });
    } catch (error) {
      console.error('[webhook] Error processing webhook:', error);
      if (!res.headersSent) {
        res.status(500).send('Internal webhook processing error.');
      }
    }
  });
  console.log('[webhook] Webhook endpoint enabled at POST /webhook');
}

// `version` is what updates compare (`dev-<sha>` on a development build, #4119); `build` says what it was built from.
const healthBuild = proprBuildInfo();
app.get('/health', (_req: Request, res: Response) => {
  res.json({
    status: 'ok',
    version: healthBuild.version,
    build: { channel: healthBuild.channel, packageVersion: healthBuild.packageVersion, sha: healthBuild.sha, builtAt: healthBuild.builtAt, label: healthBuild.label },
    connect_mcp: getConnectMcpState(),
  });
});

// Create HTTP server to wrap Express app (required for Socket.IO)
const httpServer: HttpServer = createServer(app);

async function initializeNotificationBackground(): Promise<void> {
  resolvedWebPushConfiguration = resolveInstanceWebPushConfiguration();
  if (!resolvedWebPushConfiguration.configured && resolvedWebPushConfiguration.issue !== 'disabled') {
    console.warn(`[notifications] Web Push unavailable: ${
      WEB_PUSH_CONFIGURATION_WARNINGS[resolvedWebPushConfiguration.issue]
    }`);
  }
  const vapidEnvironment = {
    WEB_PUSH_VAPID_SUBJECT: process.env.WEB_PUSH_VAPID_SUBJECT,
    WEB_PUSH_VAPID_PUBLIC_KEY: process.env.WEB_PUSH_VAPID_PUBLIC_KEY,
    WEB_PUSH_VAPID_PRIVATE_KEY: process.env.WEB_PUSH_VAPID_PRIVATE_KEY,
  };
  try {
    // Both background implementations read their startup configuration from
    // the environment; the worker copies it before loading the dispatcher.
    if (resolvedWebPushConfiguration.configured) {
      process.env.WEB_PUSH_VAPID_SUBJECT = resolvedWebPushConfiguration.subject;
      process.env.WEB_PUSH_VAPID_PUBLIC_KEY = resolvedWebPushConfiguration.publicKey;
      process.env.WEB_PUSH_VAPID_PRIVATE_KEY = resolvedWebPushConfiguration.privateKey;
    }
    notificationBackground = await startNotificationBackgroundService(db);
    webPushDispatcherConfigured = notificationBackground.webPushDispatcherConfigured;
  } finally {
    for (const [name, value] of Object.entries(vapidEnvironment)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

export interface StartedApiServer {
  /** Stops intake, closes every API-owned resource, then the HTTP server. Never exits the process. */
  close(): Promise<void>;
}

export interface StartApiServerOptions {
  /** Install the standalone SIGTERM handler that closes and exits (default true). */
  installSignalHandlers?: boolean;
  flySetupSession?: FlySetupSession;
}

function registerFlySetupSessionRoute(flySetupSession?: FlySetupSession): void {
  if (!demoMode && flySetupSession) {
    app.get(FLY_SETUP_SESSION_PATH, createFlySetupSessionHandler(flySetupSession));
  }
}

/**
 * Login and usage-probe Machines a previous control plane left running hold Fly
 * Machine slots until their backstop ends: destroy them. In the background: the
 * sweep never throws, and must not hold up startup on the Fly API.
 */
function reclaimLeftoverFlyLoginMachines(): void {
  if (!process.env.PROPR_FLY_APP?.trim()) return;
  void new FlyMachinesRuntime().reclaimLeftoverLogins().then(reclaimed => {
    if (reclaimed > 0) console.log(`Destroyed ${reclaimed} Fly login or usage-probe Machine(s) left by an earlier process`);
  }, () => {});
}

async function start(options: StartApiServerOptions = {}): Promise<StartedApiServer> {
  try {
    console.log('SQLite persistence is enabled');
    await runMigrations();
    if (!demoMode) await bootstrapEnvironmentSettings();
    // API chat and health checks launch agents: refuse a policy that would leave one uncapped.
    await (await import('@propr/core')).validateAgentRunAdmissionPolicy();
    // Copy extension profiles into the extension library once; never blocks startup.
    try {
      const core = await import('@propr/core');
      if (typeof core.migrateExtensionProfilesToLibrary === 'function') await core.migrateExtensionProfilesToLibrary(db);
    } catch (error) {
      console.warn('Extension library migration skipped; it will retry at the next start:', (error as Error).message);
    }
    dashboardReads = await startDashboardReadService(db);
    if (demoMode) console.log('Demo mode enabled: API uses a synthetic user, rejects mutating requests, and skips execution processors');
    await assertInstanceAdministratorConfigured();
    await initRedis();
    let stopIssueDispatchPublication: (() => void) | undefined;
    enableConfigReadCache();
    if (!demoMode) {
      stopIssueDispatchPublication = installIssueDispatchPublication();
      // Inbound plugin webhooks run in this process; their requests are held in memory only.
      const runner = new PluginWebhookRunner({ database: db });
      await runner.recover().catch(error => console.warn('Could not close webhook deliveries left by a stopped API process:', (error as Error).message));
      pluginWebhooks = { runner, receiver: new PluginWebhookReceiver({ database: db, runner }) };
      setGitHubRateBudgetStorage(
        key => redisClient.get(key),
        (key, value) => redisClient.eval(WRITE_GITHUB_RATE_WINDOW, { keys: [key], arguments: [value] }),
      );
      await initializeNotificationBackground();
      // Every API process drops its MCP cache on a published config event, so an
      // admin toggle applies across processes rather than waiting out the TTL.
      // Re-resolve immediately: authRedirect and the CORS/header middleware read
      // the resolved state synchronously and cannot trigger a resolve themselves,
      // so dropping the cache alone would leave them on the pre-change values.
      configReloadSubscription = await startConfigReloadSubscription(redisClient, async subtype => {
        invalidateConfigReadCache();
        if (subtype === 'agent_runtime_update') {
          const { AgentRegistry, loadAgentRunnerDefinitions } = await import('@propr/core');
          await loadAgentRunnerDefinitions();
          await AgentRegistry.getInstance().refresh({ afterConfigWrite: true, runtimeOnly: true });
          return;
        }
        invalidateMcpConfigCache();
        await resolveMcpConfig(db).catch(error => { console.error('Failed to resolve MCP configuration:', error); });
        // A Settings toggle can turn MCP through Connect on or off.
        void connectMcpRegistration?.trigger();
        await reloadConfigs();
      }, console, subtype => {
        if (subtype === 'agents_update' || subtype === 'synthetic_agents_update' || subtype === 'agent_runtime_update') {
          invalidateStatusAgentCache?.();
          void import('@propr/core').then(core => core.revalidateAgentRunAdmissionPolicy());
        } else if (subtype === 'repos_update') {
          void import('@propr/core').then(async core => {
            if (core.readDotWorkerConfig().length > 0) {
              invalidateStatusAgentCache?.();
              await core.AgentRegistry.getInstance().refresh();
            }
          }).catch(error => console.error('Failed to refresh Dot agent availability:', error));
        }
      });
      // Subscribe first, then enqueue the initial load through the same serial
      // chain so no settings update can race with the startup snapshot.
      await configReloadSubscription.reload();
      await detectBotUsername();
      await initializePushSubscriptionMaintenance();
      visualPreviewOAuthRefreshScheduler = await startVisualPreviewOAuthRefreshScheduler();
      try {
        const removed = await agentLoginSessionManager.cleanupOrphanedContainers();
        if (removed > 0) console.log(`Removed ${removed} orphaned agent login container(s)`);
      } catch (error) {
        // Docker-backed features surface their own errors when invoked; a
        // best-effort orphan sweep must not make the rest of the API unavailable.
        console.warn('Could not sweep orphaned agent login containers:', (error as Error).message);
      }
      reclaimLeftoverFlyLoginMachines();
    } else {
      console.log('Demo mode: skipped startup config initialization; API config reads use the curated database directly');
    }
    // Prime MCP config cache before route registration so authRedirect and CORS
    // middleware see the correct origin on the first request after startup.
    // The env-managed path keeps its pre-toggle behavior: an invalid MCP_* value,
    // or MCP_ENABLED=true in demo mode, aborts startup through start()'s catch
    // rather than leaving the MCP server silently 404ing everywhere.
    if (process.env.MCP_ENABLED === 'true' && demoMode) {
      throw new Error('MCP_ENABLED cannot be enabled in demo mode. Demo remains read-only.');
    }
    if (!demoMode) {
      if (process.env.MCP_ENABLED === 'true') {
        await resolveMcpConfig(db);
      } else {
        await resolveMcpConfig(db).catch(error => { console.error('Failed to resolve MCP configuration:', error); });
      }
      // Hosted UI tunnel mode registers with ProPR Connect in the background,
      // with backoff, so a Connect outage never delays API readiness.
      connectMcpRegistration = startConnectMcpRegistration({ database: db });
      void connectMcpRegistration.trigger();
    }
    registerFlySetupSessionRoute(options.flySetupSession);
    setupRoutes();
    // Configured Fleet transport is required for readiness. In a rolling overlap,
    // fail startup and let the supervisor restart after the old listener exits.
    // Await immediately so startup failures cannot become unhandled rejections.
    try { await fleetDataListener; }
    catch (error) {
      throw new Error('Configured Fleet data listener failed to start; refusing API readiness', { cause: error });
    }
    if (!demoMode) {
      await desktopAuthService.cleanupPairings();
      desktopPairingCleanupTimer = setInterval(() => {
        void desktopAuthService.cleanupPairings().catch(error => {
          console.warn('[desktop-auth] Pairing cleanup failed:', error);
        });
      }, 60 * 60_000);
      desktopPairingCleanupTimer.unref();
    }
    if (!demoMode) {
      const socketService = initSocketService(httpServer, (origin, callback) => {
        if (servedUiOrigin && origin === servedUiOrigin) { callback(null, true); return; }
        validateCorsOrigin(origin, callback);
      }, {
        engineMiddleware: socketAuthMiddleware.engineMiddleware,
        authenticate: authenticateSocketRequest,
      });
      console.log('[WebSocket] Socket.IO server initialized');
      socketService.initQueueFeatures({
        readSystemStatus,
        taskQueue, redisClient, db,
        notificationProjection: notificationBackground,
      });
      console.log('[WebSocket] Queue features initialized for real-time updates');
      stopApiIdleShutdown = startApiIdleShutdown({
        redis: getIoRedisClient(),
        countSessions: () => socketService.getConnectedClientCount(),
        log: { info: (details, message) => console.log(`[idle-shutdown] ${message}`, details) },
      });
      // Dial-out runner sessions: their own WebSocket endpoint and authentication,
      // outside the Express pipeline, so they are not idle-shutdown activity.
      runnerSessions = startRunnerSessions({ server: httpServer, database: db, redis: getIoRedisClient() });
      await initializeUltrafix(getIoRedisClient());
      // A plan that lands here (its epic PR's webhook) closes its epic tracking issue.
      registerEpicTrackingIssueLandingSubscriber();
      // Register the webhook processors in THIS (API) process ONLY when the API
      // actually serves webhooks — i.e. direct_webhook mode, where this process
      // owns POST /webhook and dispatches deliveries via processWebhookEvent. In
      // routing/polling modes the daemon owns event intake and the API never
      // processes deliveries, so initializing the handler here is unnecessary work
      // with possible side effects. A mode change already requires a process
      // restart, so there is nothing to gain from initializing it unconditionally.
      //
      // In direct_webhook mode the initialization is REQUIRED, not best-effort: a
      // registered /webhook endpoint with no backing handler would accept signed
      // deliveries and fail every one at runtime. Let a failure here propagate to
      // start()'s catch (which exits non-zero) so the operator sees the problem at
      // startup instead of as silent per-delivery failures.
      const { mode: apiIntakeMode } = resolveGithubEventIntakeMode({
        eventIntakeMode: process.env.GITHUB_EVENT_INTAKE_MODE,
        enableGithubWebhooks: process.env.ENABLE_GITHUB_WEBHOOKS,
      });
      if (apiIntakeMode === 'direct_webhook') {
        await initializeWebhookHandler({
          issueProcessor: processDetectedIssue,
          commentProcessor: processCommentEventWrapper,
          commentDeletedHandler: handleCommentDeletedWrapper,
          commentEditedHandler: handleCommentEditedWrapper,
          redisClient: getIoRedisClient(),
          repositoryFilter: isMonitoredRepository,
          readIntakeBlocker,
        });
        console.log('[webhook] Webhook handler initialized');
        // Webhook transitions (PR state, check runs) keep PR status blocks current.
        enablePullRequestStatusSync({}, { pauseWithAgentIntake: true });
      }
      setInterval(async () => {
        try {
          await checkAndExecuteDelayedReindex(redisClient as RedisClientType);
        } catch (error) {
          console.error('Error checking for delayed reindex:', error);
        }
      }, 30 * 1000);
    }
    httpServer.listen(PORT, HOST);
    await once(httpServer, 'listening');
    console.log(`Dashboard API server running at ${HOST}:${PORT}${demoMode ? '' : ' (with WebSocket support)'}`);

    const dotWake = startDotWakeDispatcher(db, demoMode);
    const close = async (): Promise<void> => {
      stopIssueDispatchPublication?.();
      // Stop admissions and drain Fleet handlers before their dependencies close.
      await (await fleetDataListener)?.shutdown().catch(error => {
        console.warn('Fleet listener socket cleanup refused:', error);
      });
      const shutdownTasks: ShutdownTask[] = [
        { name: 'dashboard read service', close: () => dashboardReads?.close() ?? Promise.resolve() },
        { name: 'task queue', close: () => taskQueue.close() },
        { name: 'agent runtime build queue', close: () => runtimeBuildQueue.close() },
        { name: 'agent login sessions', close: () => agentLoginSessionManager.close() },
        { name: 'redis client', close: () => redisClient.quit() }
      ];
      if (desktopPairingCleanupTimer) clearInterval(desktopPairingCleanupTimer);
      connectMcpRegistration?.stop();
      if (!demoMode) {
        shutdownTasks.push(
          { name: 'plugin webhook deliveries', close: () => pluginWebhooks?.runner.stop() ?? Promise.resolve() },
          { name: 'Dot queue wake', close: () => dotWake.close() },
          { name: 'notification background service', close: () => notificationBackground?.close() ?? Promise.resolve() },
          { name: 'visual-preview OAuth refresh scheduler', close: () => visualPreviewOAuthRefreshScheduler?.close() ?? Promise.resolve() },
          { name: 'config reload subscriber', close: () => configReloadSubscription?.close() ?? Promise.resolve() },
          { name: 'ultrafix state redis', close: () => closeUltrafixStateRedis() },
          { name: 'idle shutdown activity', close: () => stopApiIdleShutdown?.() ?? Promise.resolve() },
          { name: 'runner sessions', close: () => runnerSessions?.close() ?? Promise.resolve() },
          { name: 'socket service', close: () => closeSocketService() },
          { name: 'browser sessions', close: () => socketAuthMiddleware.close() },
          { name: 'io redis client', close: () => getIoRedisClient().quit() }
        );
      }
      await closeResources(shutdownTasks);
      await new Promise<void>(resolveClose => httpServer.close(() => resolveClose()));
      console.log('Server closed');
    };
    if (options.installSignalHandlers !== false) {
      process.on('SIGTERM', async () => {
        console.log('SIGTERM received, shutting down gracefully...');
        await close();
        process.exit(0);
      });
    }
    return { close };
  } catch (error) {
    console.error('Failed to start server:', error);
    process.exit(1);
  }
}

/** Composable entry for supervisors (all-in-one) that own signal handling and exit. */
export function startApiServer(options: StartApiServerOptions = {}): Promise<StartedApiServer> {
  return start(options);
}

// Importing supervisors and symlinked entries retain the production startup contract.
// Composition tests explicitly disable infrastructure startup before importing.
if (process.env.PROPR_API_DISABLE_AUTOSTART !== '1') void start();

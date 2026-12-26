import { IMAGE_BUILD_ROUTE_DOCS } from './routeDocsImageBuild.js';
import { IMAGE_ARTIFACT_ROUTE_DOCS } from './routeDocsImageArtifact.js';
import { IMAGE_SOURCE_ROUTE_DOCS } from './routeDocsImageSource.js';
import { AGENT_RUNTIME_ROUTE_DOCS } from './routeDocsAgentRuntime.js';
import { ADMIN_ROUTE_DOCS } from './routeDocsAdmin.js';
import { GOAL_ROUTE_DOCS } from './routeDocsGoals.js';
import { PLAN_QUEUE_ROUTE_DOCS } from './routeDocsPlanQueue.js';
import { STATS_ROUTE_DOCS } from './routeDocsStats.js';
import { SYSTEM_ROUTE_DOCS } from './routeDocsSystem.js';
import { SCOPED_TOKEN_ROUTE_DOCS } from './routeDocsScopedToken.js';
import { EXTENSION_OAUTH_ROUTE_DOCS } from './routeDocsExtensionOAuth.js';
import { PLUGIN_ROUTE_DOCS } from './routeDocsPlugins.js';
import { TASK_ROUTE_DOCS } from './routeDocsTasks.js';
import { IDLE_SHUTDOWN_ROUTE_DOCS } from './routeDocsIdleShutdown.js';
import { PROPR_UPDATE_ROUTE_DOCS } from './routeDocsProprUpdate.js';
import { INSTANCE_SPRITES_ROUTE_DOCS } from './routeDocsInstanceSprites.js';
import { MCP_SETUP_ROUTE_DOCS } from './routeDocsMcpSetup.js';
import { MODEL_CATALOG_ROUTE_DOCS } from './routeDocsModelCatalog.js';
import { DOT_WAKE_EMAIL_ROUTE_DOCS } from './routeDocsDotWakeEmail.js';
import { DOT_WORKER_ROUTE_DOCS } from './routeDocsDotWorker.js';
import { RUNNER_ROUTE_DOCS } from './routeDocsRunners.js';
import type { RouteDoc } from './types.js';

/**
 * OpenAPI annotations keyed by `METHOD /express/path`, the sibling table of
 * `routeRegistry.ts`. Registered routes without an entry are still published,
 * marked `x-undocumented: true`; add entries here to drive that count to zero.
 */
export const ROUTE_DOCS: Readonly<Record<string, RouteDoc>> = {
  ...ADMIN_ROUTE_DOCS,
  ...AGENT_RUNTIME_ROUTE_DOCS,
  ...IMAGE_SOURCE_ROUTE_DOCS,
  ...IMAGE_ARTIFACT_ROUTE_DOCS,
  ...IMAGE_BUILD_ROUTE_DOCS,
  ...GOAL_ROUTE_DOCS,
  ...STATS_ROUTE_DOCS,
  ...SYSTEM_ROUTE_DOCS,
  ...SCOPED_TOKEN_ROUTE_DOCS,
  ...EXTENSION_OAUTH_ROUTE_DOCS,
  ...PLUGIN_ROUTE_DOCS,
  ...TASK_ROUTE_DOCS,
  ...PLAN_QUEUE_ROUTE_DOCS,
  ...IDLE_SHUTDOWN_ROUTE_DOCS,
  ...PROPR_UPDATE_ROUTE_DOCS,
  ...INSTANCE_SPRITES_ROUTE_DOCS,
  ...MCP_SETUP_ROUTE_DOCS,
  ...RUNNER_ROUTE_DOCS,
  ...DOT_WORKER_ROUTE_DOCS,
  ...DOT_WAKE_EMAIL_ROUTE_DOCS,
  ...MODEL_CATALOG_ROUTE_DOCS,
};

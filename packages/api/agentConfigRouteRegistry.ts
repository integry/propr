import { refuseDemoViewer, requireManageAgents } from './permissionGuards.js';
import type { RouteEntry } from './routeRegistry.js';
import type { createConfigRoutes } from './routes/configRoutes.js';

type AgentConfigHandlers = Pick<ReturnType<typeof createConfigRoutes>,
  'getProviderAccountGroups' | 'putProviderAccountGroup' | 'getAgents' | 'postAgents' | 'patchAgentRuntime' | 'getSyntheticAgents' | 'postSyntheticAgents' | 'getDotWakeEmail' | 'putDotWakeEmail' | 'getModelCatalog' | 'applyModelCatalog'>;

export function createAgentConfigRouteEntries(routes: AgentConfigHandlers): RouteEntry[] {
  return [
    ['get', '/api/config/provider-account-groups', requireManageAgents, refuseDemoViewer, routes.getProviderAccountGroups],
    ['put', '/api/config/provider-account-groups/:provider', requireManageAgents, refuseDemoViewer, routes.putProviderAccountGroup],
    ['get', '/api/config/agents/model-catalog', requireManageAgents, refuseDemoViewer, routes.getModelCatalog],
    ['post', '/api/config/agents/model-catalog/apply', requireManageAgents, refuseDemoViewer, routes.applyModelCatalog],
    ['get', '/api/config/agents/dot/wake-email', requireManageAgents, refuseDemoViewer, routes.getDotWakeEmail],
    ['put', '/api/config/agents/dot/wake-email', requireManageAgents, refuseDemoViewer, routes.putDotWakeEmail],
    ['get', '/api/config/agents', requireManageAgents, routes.getAgents],
    ['post', '/api/config/agents', requireManageAgents, routes.postAgents],
    ['patch', '/api/config/agents/:alias/runtime', requireManageAgents, routes.patchAgentRuntime],
    ['get', '/api/config/synthetic-agents', requireManageAgents, routes.getSyntheticAgents],
    ['post', '/api/config/synthetic-agents', requireManageAgents, routes.postSyntheticAgents],
  ];
}

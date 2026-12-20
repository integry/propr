import type { Request, Response, Router } from 'express';
import { effectiveAgentRuntimeName, getAgentRegistry, loadAgents, agentRunnerKind, parseAgentRunnerList, runsOffWorker, type AgentConfig } from '@propr/core';
import { refuseDemoViewer, requireManageAgents } from '../permissionGuards.js';
import { createPiModelDiscovery, PiModelDiscoveryError, type PiModelDiscovery } from '../services/piModelDiscovery.js';

let shared: PiModelDiscovery | undefined;

/**
 * The process-wide discovery cache, shared by the HTTP route and the
 * `discover_agent_models` MCP tool so both see one result per credential state.
 */
export function getPiModelDiscovery(): PiModelDiscovery {
  shared ??= createPiModelDiscovery({
    loadAgents,
    createAgent: config => getAgentRegistry().createAgentFromConfig(config),
    resolveRuntime: effectiveAgentRuntimeName,
    resolveImage: resolveDiscoveryImage,
  });
  return shared;
}

/**
 * The image a discovery runs on, resolved like the health check's. Disabled
 * agents (new ones start disabled) are not registered: they run on the shared
 * base image when it is present locally.
 */
async function resolveDiscoveryImage(config: AgentConfig): Promise<{ image?: string; error?: string }> {
  // The preferred runner's kind, not its id: a runner named `flym4` of kind `plugin` runs off the worker too.
  const preferred = parseAgentRunnerList(config.runtime)[0];
  if (preferred !== undefined && runsOffWorker(agentRunnerKind(preferred))) return { image: config.dockerImage };
  // Loaded lazily: agentRoutes registers these routes.
  const { hasLocalDockerImage, resolveHealthCheckImage } = await import('./agentRoutes.js');
  if (getAgentRegistry().getAgentById(config.id)) return resolveHealthCheckImage(config);
  return await hasLocalDockerImage(config.dockerImage)
    ? { image: config.dockerImage }
    : { error: 'The agent image is not available yet. Check the worker status, then try again.' };
}

/** Test helper: replace (or reset with undefined) the shared discovery. */
export function setPiModelDiscoveryForTesting(discovery: PiModelDiscovery | undefined): void {
  shared = discovery;
}

async function respond(res: Response, discovery: PiModelDiscovery, agentId: string, refresh: boolean): Promise<void> {
  try {
    const result = await discovery(agentId, { refresh });
    if (!result) {
      res.status(404).json({ error: 'Agent not found' });
      return;
    }
    res.json(result);
  } catch (error) {
    if (error instanceof PiModelDiscoveryError) {
      res.status(error.status).json({ error: 'Could not discover models', details: error.message });
      return;
    }
    res.status(500).json({ error: 'Could not discover models' });
  }
}

/**
 * `GET /api/agents/:agentId/discovered-models` serves the cached result
 * (`?refresh=true` asks Pi again); `POST .../refresh` always asks Pi again.
 */
export function registerPiModelDiscoveryRoutes(router: Router): void {
  router.get('/:agentId/discovered-models', requireManageAgents, refuseDemoViewer, async (req: Request, res: Response): Promise<void> => {
    await respond(res, getPiModelDiscovery(), String(req.params.agentId), req.query.refresh === 'true');
  });
  router.post('/:agentId/discovered-models/refresh', requireManageAgents, refuseDemoViewer, async (req: Request, res: Response): Promise<void> => {
    await respond(res, getPiModelDiscovery(), String(req.params.agentId), true);
  });
}
